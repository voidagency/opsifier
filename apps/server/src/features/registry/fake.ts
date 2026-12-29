import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REGISTRY_PORT, registryPatternCovers } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { FakeDriver, type FakeExecConversation } from "../../core/docker";
import { CONFIG_FILE, PASSWORDS_FILE, registrySettingsDir } from "../services/compile/registry";
import { listServiceRecords, type ServiceRecord } from "../services/repo";
import { SimulatedZot, type ZotAnswer, type ZotRequest } from "./simulated-zot";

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

/** The answer as it goes over the wire. */
export function writtenAnswer({ status, headers = {}, body }: ZotAnswer): string {
  const text = body === undefined ? "" : JSON.stringify(body);
  const whole = Buffer.byteLength(text) <= LONGEST_WITH_LENGTH;
  const lines = [
    `HTTP/1.1 ${status} ${REASONS[status] ?? ""}`.trimEnd(),
    ...Object.entries({
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
      ...(whole ? { "Content-Length": String(Buffer.byteLength(text)) } : { "Transfer-Encoding": "chunked" }),
    }).map(([name, value]) => `${name}: ${value}`),
  ];
  return `${lines.join("\r\n")}${HEAD_END}${whole ? text : inPieces(text)}`;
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

/** The stand-in behind one registry of the simulated Docker. It keeps its images for as long as the process runs. */
export function simulatedZotOf(deps: Pick<AppDeps, "config" | "db" | "docker">, id: string): SimulatedZot {
  if (!(deps.docker instanceof FakeDriver)) {
    throw new Error("Only a simulated Docker has simulated registries.");
  }
  const known = zots.get(deps.docker) ?? new Map<string, SimulatedZot>();
  zots.set(deps.docker, known);
  const zot =
    known.get(id) ??
    new SimulatedZot(() => {
      const record = listServiceRecords(deps.db).find((candidate) => candidate.id === id);
      if (record === undefined) {
        return null;
      }
      const folder = registrySettingsDir(deps.config.dataDir, record.projectName, record.name);
      try {
        return {
          config: readFileSync(join(folder, CONFIG_FILE), "utf8"),
          passwords: readFileSync(join(folder, PASSWORDS_FILE), "utf8"),
        };
      } catch {
        return null;
      }
    });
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
        say(writtenAnswer(zot.answer(next.request)));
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
    }
    return connectedTo(zot);
  };
}
