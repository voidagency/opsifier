import type { ExposedPorts, ListeningPort } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import type { TaskInfo } from "../../core/docker";
import { withinDeadline } from "../../core/docker/deadline";
import { runInDatabase } from "../databases/exec";
import { qualifiedName } from "./compile";
import type { ServiceTarget } from "./service";

/** Where a program in a container waits for connections: on every address it has, or on one of them. */
export interface Listener {
  address: string;
  port: number;
}

/** On the first line of `/proc/net/tcp`. Without it, nothing was read. */
const HEADER = "local_address";
const LISTENING = "0A";
/** Docker's own name server, which is in every container on a network it made. */
const NAME_SERVER = "127.0.0.11";
/** Shortened by tests. */
export const listeningTiming = { readMs: 5_000 };
/** The kernel gives what listens first, then a line for each connection of a busy program. */
const READ_MAX_CHARS = 1024 * 1024;
/** An address or a port more than these says nothing more. */
const MAX_NAMED = 5;
/** A page asks each time somebody opens it: what was just read serves them all. */
const SHARED_MS = 5_000;
/** Before a reading that Docker has left without an answer is asked for again: they would pile up in it. */
const ASK_AGAIN_MS = 10 * 60_000;
/** A program can open its ports one after the other: what it shows of itself at once, and its site a minute later. */
const SETTLED_AFTER_MS = 2 * 60_000;

const isEverywhere = ({ address }: Listener) => address === "0.0.0.0" || address === "::";
const isItselfOnly = ({ address }: Listener) => address === "::1" || address.startsWith("127.");
const named = (values: Iterable<string | number>) => [...new Set(values)].slice(0, MAX_NAMED).join(", ");

/** The kernel writes an address in words of four bytes, each in the server's own order: the last one first. */
function addressOf(hex: string): string | null {
  const bytes = (hex.match(/.{8}/g) ?? []).flatMap((word) =>
    (word.match(/../g) ?? []).reverse().map((byte) => Number.parseInt(byte, 16)),
  );
  if (bytes.some(Number.isNaN) || (bytes.length !== 4 && bytes.length !== 16)) {
    return null;
  }
  const isMapped = bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 255 && bytes[11] === 255;
  if (bytes.length === 4 || isMapped) {
    return bytes.slice(-4).join(".");
  }
  const groups = Array.from({ length: 8 }, (_, index) =>
    (((bytes[2 * index] ?? 0) << 8) | (bytes[2 * index + 1] ?? 0)).toString(16),
  );
  // Written the short way, as people do.
  return new URL(`http://[${groups.join(":")}]/`).hostname.slice(1, -1);
}

/** What `/proc/net/tcp` and `/proc/net/tcp6` say, one after the other. Null when they were not read. */
export function parseListeners(text: string): Listener[] | null {
  if (!text.includes(HEADER)) {
    return null;
  }
  const found = new Map<string, Listener>();
  for (const line of text.split("\n")) {
    const [, local = "", , state] = line.trim().split(/\s+/);
    const [hex = "", hexPort = ""] = local.split(":");
    const port = Number.parseInt(hexPort, 16);
    const address = state === LISTENING && port > 0 ? addressOf(hex) : null;
    if (address !== null && address !== NAME_SERVER) {
      found.set(`${address} ${port}`, { address, port });
    }
  }
  return [...found.values()];
}

/** What a service's own container said, and since when it runs. */
interface Heard {
  listeners: Listener[] | null;
  since: number;
}

async function readListeners(
  deps: Pick<AppDeps, "docker">,
  target: ServiceTarget,
  signal: AbortSignal,
): Promise<Heard | null> {
  const service = qualifiedName(target.projectName, target.serviceName);
  // The version before can go on for a while after it was asked to stop, and it isn't the one to speak of.
  const isMeant = ({ state, desiredState }: TaskInfo) => state === "running" && desiredState === "running";
  const [task] = (await deps.docker.listTasks({ service }))
    .filter((one) => isMeant(one) && one.containerId !== null)
    .toSorted((one, other) => other.createdAt.localeCompare(one.createdAt));
  if (task?.containerId == null) {
    return null;
  }
  const { output, cut } = await runInDatabase(
    deps,
    service,
    { command: ["cat", "/proc/net/tcp", "/proc/net/tcp6"], containerId: task.containerId },
    { signal, timeoutMs: listeningTiming.readMs, maxOutputChars: READ_MAX_CHARS },
  );
  // What is missing could be the very line that counts.
  return { listeners: cut ? null : parseListeners(output), since: Date.parse(task.updatedAt) };
}

/** Docker can take a command and never start it. */
const heardInTime = (reading: Promise<Heard | null>): Promise<Heard | null> =>
  withinDeadline(reading, "read what listens", listeningTiming.readMs).catch(() => null);

/**
 * Where what runs of a service listens, as its own container sees it. Null when nothing can say: an image
 * without the usual commands, for one. It only throws when whatever asks for it is cancelled.
 */
export async function listenersOf(
  deps: Pick<AppDeps, "docker">,
  target: ServiceTarget,
  signal: AbortSignal,
): Promise<Listener[] | null> {
  const heard = await heardInTime(readListeners(deps, target, signal));
  signal.throwIfAborted();
  return heard?.listeners ?? null;
}

/** By how many of its container's addresses a port can be reached: one alone may not be the one the proxy comes by. */
function reachOf(there: readonly Listener[]): ListeningPort["reach"] {
  const reachable = there.filter((one) => !isItselfOnly(one));
  if (reachable.length === 0) {
    return "itself";
  }
  return reachable.length > 1 || reachable.some(isEverywhere) ? "everywhere" : "one_address";
}

interface Reading {
  at: number;
  /** What it says, for whoever waits no longer than it may take. */
  heard: Promise<Heard | null>;
  /** Whether Docker has yet to be done with it, however long ago it was asked. */
  isPending: boolean;
}

const readings = new WeakMap<AppDeps["docker"], Map<string, Reading>>();

/** One reading at a time for each service, or a few an hour of a Docker that starts none of them. */
function readingOf(deps: Pick<AppDeps, "docker" | "now">, target: ServiceTarget): Reading {
  const known = readings.get(deps.docker) ?? new Map<string, Reading>();
  readings.set(deps.docker, known);
  const name = qualifiedName(target.projectName, target.serviceName);
  const last = known.get(name);
  if (last !== undefined && deps.now() - last.at < (last.isPending ? ASK_AGAIN_MS : SHARED_MS)) {
    return last;
  }
  const asked = readListeners(deps, target, new AbortController().signal).catch(() => null);
  const reading: Reading = { at: deps.now(), heard: heardInTime(asked), isPending: true };
  asked.then(() => {
    reading.isPending = false;
  });
  known.set(name, reading);
  return reading;
}

const portsAmong = (listeners: readonly Listener[]): ListeningPort[] =>
  [...new Set(listeners.map(({ port }) => port))]
    .sort((one, other) => one - other)
    .map((port) => ({ port, reach: reachOf(listeners.filter((one) => one.port === port)) }));

/**
 * The ports that what runs of a service listens on at this moment, the lowest first, null when nothing can say, and
 * whether it started too lately for these to be all of them.
 */
export async function listeningPortsOf(
  deps: Pick<AppDeps, "docker" | "now">,
  target: ServiceTarget,
): Promise<Pick<ExposedPorts, "listening" | "justStarted">> {
  const heard = await readingOf(deps, target).heard;
  const listeners = heard?.listeners ?? null;
  return {
    listening: listeners && portsAmong(listeners),
    justStarted: heard !== null && deps.now() - heard.since < SETTLED_AFTER_MS,
  };
}

const EVERYWHERE = "Have it listen on 0.0.0.0, which is every address it has.";
/** The one everybody meets: this server takes its address from a variable Docker fills in by itself. */
const NEXT_SERVER = "The standalone server of Next.js does with the variable HOSTNAME set to 0.0.0.0.";

/**
 * What keeps the proxy from being answered on any of these ports of a service, and what to change. Null when
 * what listens does not explain it.
 */
export function whySilent(
  { serviceName }: Pick<ServiceTarget, "serviceName">,
  listeners: readonly Listener[],
  ports: readonly number[],
  { hasDomain }: { hasDomain: boolean },
): string | null {
  const there = listeners.filter(({ port }) => ports.includes(port));
  if (there.some(isEverywhere)) {
    return null;
  }
  const reachable = there.filter((one) => !isItselfOnly(one));
  const [address, another] = new Set(reachable.map((one) => one.address));
  if (another !== undefined) {
    return null;
  }
  if (address !== undefined) {
    return `${serviceName} listens on port ${named(reachable.map(({ port }) => port))} of ${address} only, one of the addresses its container has, and the proxy comes by another. ${EVERYWHERE} ${NEXT_SERVER}`;
  }
  if (there.length > 0) {
    return `${serviceName} listens on port ${named(there.map(({ port }) => port))} of ${named(there.map((one) => one.address))} only, which nothing outside its container can reach. ${EVERYWHERE}`;
  }
  const elsewhere = listeners.filter((one) => !isItselfOnly(one));
  if (elsewhere.length > 0) {
    const instead = `Something in ${serviceName} listens on port ${named(elsewhere.map(({ port }) => port))} instead.`;
    return hasDomain ? `${instead} If its site is there, that is the port to give its domain.` : instead;
  }
  return listeners.length === 0
    ? `Nothing in ${serviceName} listens on any port yet.`
    : `What listens in ${serviceName} does so on ${named(listeners.map((one) => one.address))} only, on port ${named(listeners.map(({ port }) => port))}, which nothing outside its container can reach. ${EVERYWHERE}`;
}

/**
 * A program that answers on one of its container's addresses only: the one the proxy comes by, this time. Null
 * for one that listens on several of them, or on all.
 */
export function onlyByLuck(
  { serviceName }: Pick<ServiceTarget, "serviceName">,
  listeners: readonly Listener[],
  port: number,
): string | null {
  const [only, another] = listeners.filter((one) => one.port === port && !isItselfOnly(one));
  if (only === undefined || another !== undefined || isEverywhere(only)) {
    return null;
  }
  return `${serviceName} listens on ${only.address} only, one of the addresses its container has. The next time it starts, that may be another one, by which the proxy doesn't come. ${EVERYWHERE} ${NEXT_SERVER}`;
}
