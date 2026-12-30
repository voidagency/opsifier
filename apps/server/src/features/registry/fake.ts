import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REGISTRY_PORT, registryPatternCovers } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import {
  FakeDriver,
  type FakeExecConversation,
  type RegistryAuth,
  type RegistryReply,
} from "../../core/docker";
import { listServiceDomains } from "../service-tabs/domains/repo";
import { CONFIG_FILE, PASSWORDS_FILE, registrySettingsDir, SOURCE_FILE } from "../services/compile/registry";
import { listServiceRecords, type ServiceRecord } from "../services/repo";
import { serviceDir } from "../services/service";
import { listSiteRelays } from "../site-relay/repo";
import { type AskAddress, answerAddressesWith } from "./copies/source";
import { addressOf } from "./projects/right";
import { SimulatedZot, type ZotAnswer, type ZotRequest } from "./simulated-zot";
import { readReference } from "./users";

const HEAD_END = "\r\n\r\n";
/** Past this, what serves Zot no longer says how long its answer is, and sends it in pieces. */
const LONGEST_WITH_LENGTH = 2048;
const PIECE = 4096;

const REASONS: Record<number, string> = {
  200: "OK",
  202: "Accepted",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
};

function inPieces(body: string): string {
  const bytes = Buffer.from(body);
  let text = "";
  for (let at = 0; at < bytes.length; at += PIECE) {
    const piece = bytes.subarray(at, at + PIECE);
    text += `${piece.length.toString(16)}\r\n${piece.toString("latin1")}\r\n`;
  }
  return `${text}0\r\n\r\n`;
}

/** The answer as it goes over the wire. To a HEAD, it says how long it would be and leaves out the rest. */
export function writtenAnswer({ status, headers = {}, body, ...given }: ZotAnswer, isHead = false): string {
  const text = given.text ?? (body === undefined ? "" : JSON.stringify(body));
  const whole = Buffer.byteLength(text) <= LONGEST_WITH_LENGTH;
  const lines = [
    `HTTP/1.1 ${status} ${REASONS[status] ?? ""}`.trimEnd(),
    ...Object.entries({
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
      ...(whole ? { "Content-Length": String(Buffer.byteLength(text)) } : { "Transfer-Encoding": "chunked" }),
    }).map(([name, value]) => `${name}: ${value}`),
  ];
  return `${lines.join("\r\n")}${HEAD_END}${isHead ? "" : whole ? text : inPieces(text)}`;
}

/** Takes the first whole request off what was heard, or answers null while it is not all there. */
export function takeRequest(heard: Buffer): { request: ZotRequest; left: Buffer } | null {
  const end = heard.indexOf(HEAD_END);
  if (end === -1) {
    return null;
  }
  const [first = "", ...lines] = heard.toString("latin1", 0, end).split("\r\n");
  const [method = "", path = "", protocol] = first.split(" ");
  if (protocol !== "HTTP/1.1") {
    throw new Error(`Zot would not take this for a request: ${first}`);
  }
  const headers = Object.fromEntries(
    lines.map((line) => {
      const colon = line.indexOf(":");
      return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()];
    }),
  );
  const start = end + HEAD_END.length;
  const length = Number(headers["content-length"] ?? 0);
  if (heard.length < start + length) {
    return null;
  }
  const body = heard.toString("utf8", start, start + length);
  return { request: { method, path, headers, body }, left: heard.subarray(start + length) };
}

const zots = new WeakMap<FakeDriver, Map<string, SimulatedZot>>();

type World = Pick<AppDeps, "config" | "db" | "docker" | "now">;
/** The simulated servers there are in this process: a panel, and in tests its nodes. */
const worlds = new Set<World>();

/** One of a server's registries, when it runs. */
function runningAt(deps: World, isIt: (record: ServiceRecord) => boolean): SimulatedZot | null {
  const { docker } = deps;
  const record = listServiceRecords(deps.db).find((one) => one.spec.registry !== null && isIt(one));
  return record?.id != null &&
    docker instanceof FakeDriver &&
    docker.isServiceRunning(`${record.projectName}_${record.name}`)
    ? simulatedZotOf(deps, record.id)
    : null;
}

/** What the proxy of one server has for an address: the panel's passes some on to the node they are on. */
function proxiedBy(world: World, host: string, https: boolean): SimulatedZot | null {
  const passed =
    world.config.link === null ? listSiteRelays(world.db).find((row) => row.host === host) : undefined;
  if (passed !== undefined) {
    const isIt = ({ id }: ServiceRecord) => id === passed.serviceId;
    return [...worlds].map((one) => runningAt(one, isIt)).find((zot) => zot !== null) ?? null;
  }
  return runningAt(world, ({ projectName, name }) =>
    listServiceDomains(world.db, projectName, name).some(
      (domain) => domain.host === host && domain.https === https,
    ),
  );
}

/**
 * What answers on an address, seen from a server: one on its own network, or whatever a name leads to. A name
 * leads to the panel's server, which has the service or passes on to the one that does, or to a node.
 */
function reachFrom(deps: World, url: string): SimulatedZot | null {
  const { protocol, hostname, port } = new URL(url);
  // A name nobody can have stands for an address whose certificate no other server trusts.
  if (hostname.endsWith(".invalid")) {
    return null;
  }
  if (port === String(REGISTRY_PORT)) {
    return runningAt(deps, ({ projectName, name }) =>
      [`${projectName}_${name}`, `${projectName}-${name}`].includes(hostname),
    );
  }
  const isPanel = ({ config }: World): boolean => config.link === null;
  const answers = [...worlds]
    .sort((one, other) => Number(isPanel(other)) - Number(isPanel(one)))
    .map((world) => proxiedBy(world, hostname, protocol === "https:"));
  return answers.find((zot) => zot !== null) ?? null;
}

/** Asks what answers on an address, as anybody would from this server. */
const askSimulated =
  (deps: World): AskAddress =>
  async ({ host, https = true, path, method, as, here = false }) => {
    const zot = here
      ? proxiedBy(deps, host, https)
      : reachFrom(deps, `${https ? "https" : "http"}://${host}`);
    const answer = zot?.answer({
      method,
      path,
      headers: { authorization: `Basic ${Buffer.from(`${as.user}:${as.password}`).toString("base64")}` },
      body: "",
    });
    return answer === undefined
      ? null
      : { status: answer.status, digest: answer.headers?.["Docker-Content-Digest"] ?? null };
  };

const basic = (as: { username: string; password: string }): string =>
  `Basic ${Buffer.from(`${as.username}:${as.password}`).toString("base64")}`;

/** Whether an address is one of a registry of these servers, whether or not it runs. */
const isRegistryAddress = (host: string): boolean =>
  [...worlds].some(({ db }) =>
    listServiceRecords(db).some(
      ({ projectName, name, spec }) =>
        spec.registry !== null && listServiceDomains(db, projectName, name).some((row) => row.host === host),
    ),
  );

/** What Docker hears on one of these servers when it pulls an image, as anybody or with a password. */
function answerPull(deps: World, reference: string, as?: RegistryAuth): RegistryReply | undefined {
  const address = addressOf(reference)?.address.toLowerCase();
  if (address === undefined || !isRegistryAddress(address)) {
    return undefined;
  }
  const zot = reachFrom(deps, `https://${address}`);
  if (zot === null) {
    return { refusal: `Get "https://${address}/v2/": dial tcp: connect: connection refused` };
  }
  const { image, tag, digest } = readReference(reference);
  const { status, headers = {} } = zot.answer({
    method: "GET",
    path: `/v2/${image.slice(address.length + 1)}/manifests/${digest ?? tag ?? "latest"}`,
    headers: as === undefined ? {} : { authorization: basic(as) },
    body: "",
  });
  const found = headers["Docker-Content-Digest"];
  if (found !== undefined) {
    return { digest: found };
  }
  return {
    refusal:
      status === 404 ? `manifest for ${reference} not found: manifest unknown` : `unauthorized: ${status}`,
  };
}

/** The stand-in behind one registry of the simulated Docker. It keeps its images for as long as the process runs. */
export function simulatedZotOf(deps: World, id: string): SimulatedZot {
  if (!(deps.docker instanceof FakeDriver)) {
    throw new Error("Only a simulated Docker has simulated registries.");
  }
  const known = zots.get(deps.docker) ?? new Map<string, SimulatedZot>();
  zots.set(deps.docker, known);
  const settings = () => {
    const record = listServiceRecords(deps.db).find((candidate) => candidate.id === id);
    if (record === undefined) {
      return null;
    }
    const folder = registrySettingsDir(deps.config.dataDir, record.projectName, record.name);
    const read = (name: string): string | null => {
      try {
        return readFileSync(join(folder, name), "utf8");
      } catch {
        return null;
      }
    };
    const [config, passwords] = [read(CONFIG_FILE), read(PASSWORDS_FILE)];
    return config === null || passwords === null ? null : { config, passwords, source: read(SOURCE_FILE) };
  };
  const zot = known.get(id) ?? new SimulatedZot(settings, deps.now, (url) => reachFrom(deps, url));
  known.set(id, zot);
  return zot;
}

const SPACES = ["bakery", "garage", "library", "orchard", "museum", "harbour", "cinema", "base"];
const PARTS = [
  "web",
  "api",
  "worker",
  "search",
  "mailer",
  "admin",
  "docs",
  "import",
  "cron",
  "proxy",
  "media",
];
const DAY_MS = 86_400_000;

/**
 * What the local preview has to show: a registry is empty at first, as a new one is, and is found with
 * images once somebody was given the right to send them.
 */
function fillForPreview(zot: SimulatedZot, record: ServiceRecord, now: number): void {
  const pushed = (record.spec.registry?.accesses ?? []).filter(({ level }) => level === "push");
  if (zot.images.size > 0 || pushed.length === 0) {
    return;
  }
  const names = SPACES.flatMap((space) => PARTS.map((part) => `${space}/${part}`));
  const covered = names.filter((name) =>
    pushed.some(({ images }) => images.some((image) => registryPatternCovers(image, name))),
  );
  const whole = pushed.flatMap(({ images }) => images.filter((image) => !image.endsWith("*")));
  for (const [index, image] of [...covered, ...whole].entries()) {
    const releases = 1 + (index % 4);
    for (let release = 0; release < releases; release += 1) {
      const age = (index * 7 + (releases - release) * 11) % 400;
      const at = new Date(now - age * DAY_MS - index * 61_000).toISOString();
      zot.push(image, release === releases - 1 ? "latest" : `1.${release}.0`, {
        pushedAt: at,
        builtAt: new Date(Date.parse(at) - 240_000).toISOString(),
        bytes: 38_000_000 + ((index * 7919 + release * 104_729) % 900) * 1_000_000,
        downloads: (index * 37 + release * 13) % 240,
        ...(index % 9 === 0 ? { arch: ["amd64", "arm64"] } : {}),
      });
    }
    // A tag that every build sends again.
    for (let build = 0; index % 4 === 0 && build < 6; build += 1) {
      zot.push(image, "dev", {
        pushedAt: new Date(now - ((5 - build) * 3 + 2) * DAY_MS - index * 61_000).toISOString(),
        bytes: 120_000_000 + build * 3_000_000,
        attested: true,
      });
    }
    // What a branch under review leaves behind, a few a week.
    for (let review = 0; index % 3 === 0 && review < 14; review += 1) {
      const at = new Date(now - (review * 4 + (index % 4)) * DAY_MS - index * 61_000).toISOString();
      zot.push(image, `review-${120 - review * 3 + index}`, {
        pushedAt: at,
        bytes: 90_000_000 + ((index * 31 + review * 17) % 60) * 1_000_000,
        downloads: review % 3,
        ...(review % 3 === 0 ? {} : { downloadedAt: at }),
      });
    }
  }
}

/** What has no tag shows nowhere but in its files, once there is a folder for them. */
function keepOnDisk(deps: AppDeps, zot: SimulatedZot, { projectName, name, spec }: ServiceRecord): void {
  const mount = spec.mounts.find(({ type }) => type === "volume");
  const folder =
    mount?.type === "volume" ? join(serviceDir(deps, projectName, name), "volumes", mount.name) : null;
  if (folder !== null && existsSync(folder)) {
    zot.keepOn(folder);
  }
}

/** Speaks HTTP with whoever holds the other end, as the program behind the connection would. */
function connectedTo(zot: SimulatedZot): FakeExecConversation {
  let heard: Buffer = Buffer.alloc(0);
  return {
    heard(piece, { say, end }) {
      heard = Buffer.concat([heard, piece]);
      for (let next = takeRequest(heard); next !== null; next = takeRequest(heard)) {
        heard = next.left;
        say(writtenAnswer(zot.answer(next.request), next.request.method === "HEAD"));
        if (next.request.headers.connection === "close") {
          end(0);
          return;
        }
      }
    },
  };
}

const NOBODY_THERE = (host: string): FakeExecConversation => ({
  heard: (_piece, { end }) => end(1, `nc: bad address '${host}'\n`),
});

/**
 * `OPSIFIER_DRIVER=fake` has no registry to talk to, so the connection to one is made here to a stand-in,
 * which goes by the very files the panel wrote for it.
 */
export function installRegistrySimulation(deps: AppDeps): void {
  const { docker } = deps;
  if (!(docker instanceof FakeDriver)) {
    return;
  }
  worlds.add(deps);
  answerAddressesWith(deps, askSimulated(deps));
  docker.askRegistry = (reference, as) => answerPull(deps, reference, as);
  docker.execConversation = ({ command }) => {
    const [program, , client, host = "", port] = command;
    if (program !== "timeout" || client !== "nc" || port !== String(REGISTRY_PORT)) {
      return undefined;
    }
    const record = listServiceRecords(deps.db).find(
      ({ projectName, name, spec }) => spec.registry !== null && host === `${projectName}_${name}`,
    );
    if (record?.id == null || !docker.isServiceRunning(host)) {
      return NOBODY_THERE(host);
    }
    const zot = simulatedZotOf(deps, record.id);
    if (deps.config.environment !== "test") {
      fillForPreview(zot, record, deps.now());
      keepOnDisk(deps, zot, record);
    }
    return connectedTo(zot);
  };
}

/** That server is gone: nothing answers there any more. */
export function removeRegistrySimulation(deps: AppDeps): void {
  worlds.delete(deps);
}
