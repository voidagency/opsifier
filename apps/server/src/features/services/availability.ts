import { setTimeout as sleep } from "node:timers/promises";
import { PROXY_CONTAINER } from "../../bootstrap/proxy-container";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { withinDeadline } from "../../core/docker/deadline";
import { runInDatabase, SUCCESS_MARKER } from "../databases/exec";
import { PROXY_SERVICE } from "../projects/network";
import { listDomainRows } from "../service-tabs/domains/service";
import { qualifiedName } from "./compile";
import { listenersOf, onlyByLuck, whySilent } from "./listening";
import { inspectOwnedService } from "./ownership";
import type { ServiceTarget } from "./service";

const SILENT_MARKER = "opsifier-silent";
/** How many times longer a program is given to answer when it runs through an emulator. */
const EMULATED_PATIENCE = 5;
/** An image can declare a whole range of ports. No more of them than this are tried. */
const MAX_TRIED_PORTS = 10;
/** How many times in a row the proxy may fail to tell before nobody counts on it. */
const MOST_UNTOLD = 3;
/** More than any question to the proxy takes. Docker can accept one and never ask it. Shortened by tests. */
export const proxyTiming = { answerMs: 45_000 };

/** Run where the proxy runs, so it goes over the same network the service's traffic arrives on. */
const PROBE_SCRIPT = `command -v nc >/dev/null 2>&1 || exit 0; nc -z -w 3 "$PROBE_HOST" "$PROBE_PORT" && echo ${SUCCESS_MARKER} || echo ${SILENT_MARKER}`;

/** Asks for one page as the proxy would, and says no more than the first status it gets: it may lead elsewhere. */
const ANSWER_SCRIPT = `command -v wget >/dev/null 2>&1 || exit 0; wget -S -T 5 -O /dev/null --header "Host: $PROBE_SITE" "http://$PROBE_HOST:$PROBE_PORT$PROBE_PATH" 2>&1 | grep -m 1 -o 'HTTP/[0-9.]* [0-9][0-9][0-9]'; echo ${SUCCESS_MARKER}`;

async function runInProxy(deps: Pick<AppDeps, "docker">, script: string, env: readonly string[]) {
  const ask = async () => {
    // Its container, or a task of the Swarm service it still is on a server that has not moved it.
    const container = await deps.docker.inspectPlainContainer(PROXY_CONTAINER);
    return runInDatabase(deps, PROXY_SERVICE, {
      command: ["sh", "-c", script],
      env: [...env],
      ...(container?.state === "running" ? { containerId: PROXY_CONTAINER } : {}),
    });
  };
  return withinDeadline(ask(), "ask the proxy", proxyTiming.answerMs);
}

/** True or false when the proxy could tell, and null when it could not even try. */
export async function askProxy(
  deps: Pick<AppDeps, "docker">,
  host: string,
  port: number,
): Promise<boolean | null> {
  try {
    const { ok, output } = await runInProxy(deps, PROBE_SCRIPT, [`PROBE_HOST=${host}`, `PROBE_PORT=${port}`]);
    return ok ? true : output.includes(SILENT_MARKER) ? false : null;
  } catch {
    return null;
  }
}

/**
 * The status a service answers with itself, on one of its ports, to whoever asks for the page of that address.
 * Null when it can't be known.
 */
export async function ownAnswer(
  deps: Pick<AppDeps, "docker">,
  { projectName, serviceName }: ServiceTarget,
  port: number,
  address: URL,
): Promise<number | null> {
  try {
    const { output } = await runInProxy(deps, ANSWER_SCRIPT, [
      `PROBE_HOST=${qualifiedName(projectName, serviceName)}`,
      `PROBE_PORT=${port}`,
      `PROBE_SITE=${address.host}`,
      `PROBE_PATH=${address.pathname}${address.search}`,
    ]);
    const status = /\bHTTP\/[\d.]+ (\d{3})\b/.exec(output)?.[1];
    return status === undefined ? null : Number(status);
  } catch {
    return null;
  }
}

/**
 * The ports a service is known by, as it runs now: the one it is told, those it publishes and those its image
 * declares. One without a domain says nowhere which of them counts.
 */
export async function knownPorts(deps: Pick<AppDeps, "docker">, target: ServiceTarget): Promise<number[]> {
  const running = await inspectOwnedService(deps, target).catch(() => null);
  if (running === null) {
    return [];
  }
  const { TaskTemplate, EndpointSpec } = running.spec;
  const { Image, Env = [] } = TaskTemplate.ContainerSpec;
  const known = new Set([
    ...Env.filter((one) => one.startsWith("PORT=")).map((one) => Number(one.slice("PORT=".length))),
    ...(EndpointSpec?.Ports ?? [])
      .filter(({ Protocol = "tcp" }) => Protocol === "tcp")
      .map(({ TargetPort }) => TargetPort),
    ...(await deps.docker.imageExposedPorts(Image).catch(() => [])),
  ]);
  return [...known]
    .filter((port) => Number.isInteger(port) && port >= 1 && port <= 65535)
    .slice(0, MAX_TRIED_PORTS);
}

/**
 * Those of its known ports a service answers on right now. The same ones tell later that another version of it
 * is up. What can't be known is left out.
 */
export async function answeringPorts(
  deps: Pick<AppDeps, "docker">,
  target: ServiceTarget,
): Promise<number[]> {
  const ports = await knownPorts(deps, target);
  const host = qualifiedName(target.projectName, target.serviceName);
  const answers = await Promise.all(ports.map((port) => askProxy(deps, host, port)));
  return ports.filter((_, index) => answers[index] === true);
}

/** How long it was waited for, and whether something listens. Null when the proxy could not tell. */
export interface Listening {
  waitedMs: number;
  listens: boolean | null;
}

/**
 * Waits until something listens on one of these ports of a service, for as long as it is given. Nothing is
 * waited for when the proxy can't tell, once it was asked again: it may only have been busy.
 */
export async function untilListening(
  deps: Pick<AppDeps, "docker" | "rollout">,
  target: ServiceTarget,
  ports: readonly number[],
  { signal, patienceMs, onWait }: { signal: AbortSignal; patienceMs: number; onWait: () => void },
): Promise<Listening> {
  const host = qualifiedName(target.projectName, target.serviceName);
  const since = performance.now();
  let untold = 0;
  for (let asked = 0; ; asked += 1) {
    const answers = await Promise.all(ports.map((port) => askProxy(deps, host, port)));
    const listens = answers.includes(true) ? true : answers.includes(null) ? null : false;
    untold = listens === null ? untold + 1 : 0;
    const waitedMs = asked === 0 ? 0 : performance.now() - since;
    if (listens === true || untold === MOST_UNTOLD || performance.now() - since >= patienceMs) {
      return { waitedMs, listens };
    }
    if (asked === 0 && listens === false) {
      onWait();
    }
    await sleep(deps.rollout.pollMs, undefined, { signal });
  }
}

/** Says why nothing answers on these ports of a service, as far as its own container tells. */
export async function tellWhySilent(
  deps: Pick<AppDeps, "db" | "docker">,
  target: ServiceTarget,
  ports: readonly number[],
  ctx: Pick<ActionContext, "log" | "signal">,
): Promise<void> {
  const listeners = await listenersOf(deps, target, ctx.signal);
  const hasDomain = listDomainRows(deps.db, target).length > 0;
  const why = listeners === null ? null : whySilent(target, listeners, ports, { hasDomain });
  if (why !== null) {
    ctx.log(why);
  }
}

/**
 * A container that started has only proved that it started. Whether anything answers on the port
 * its primary domain sends traffic to is the next thing to find out. Not answering is reported and
 * not treated as a failure: every App gets a default domain, and a background worker never answers
 * on it. Returns null when there is no domain to check, or no way to check it.
 */
export async function checkAnswering(
  deps: Pick<AppDeps, "db" | "docker" | "rollout">,
  target: ServiceTarget,
  ctx: ActionContext,
  { emulated }: { emulated: boolean },
): Promise<boolean | null> {
  const primary = listDomainRows(deps.db, target).find((row) => row.isPrimary);
  if (primary === undefined) {
    return null;
  }
  const host = qualifiedName(target.projectName, target.serviceName);
  const patienceMs = deps.rollout.stableMs * (emulated ? EMULATED_PATIENCE : 1);
  const deadline = performance.now() + patienceMs;
  for (let asked = 0; ; asked += 1) {
    const answer = await askProxy(deps, host, primary.port);
    if (answer === true) {
      ctx.log(`Answering on port ${primary.port}`);
      const listeners = await listenersOf(deps, target, ctx.signal);
      const luck = listeners === null ? null : onlyByLuck(target, listeners, primary.port);
      if (luck !== null) {
        ctx.log(luck);
      }
      return true;
    }
    if (answer === null) {
      ctx.log("Could not check whether it answers: its tasks are running, and that is all this says.");
      return null;
    }
    if (performance.now() >= deadline) {
      ctx.log(
        `Its tasks are running, but nothing answers on port ${primary.port}. A started container does not prove the app works: check its logs and the port of its domain. A background worker has nothing to answer with, and can do without a domain.`,
      );
      await tellWhySilent(deps, target, [primary.port], ctx);
      return false;
    }
    if (emulated && asked === 0) {
      ctx.log(
        `Nothing answers on port ${primary.port} yet. It starts more slowly through an emulator, so it has up to ${Math.ceil(patienceMs / 1000)} s`,
      );
    }
    await sleep(deps.rollout.pollMs, undefined, { signal: ctx.signal });
  }
}
