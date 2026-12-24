import { randomInt } from "node:crypto";
import { createSocket } from "node:dgram";
import { Resolver } from "node:dns/promises";
import { answerFrom, type Resolve, resolveHost } from "../site-relay/dns";

/**
 * Whoever looks names up for this server remembers which servers a domain used, for up to two days after it
 * was given others, and answers with what the former ones say. Here the question goes to those who decide.
 */

const TIMEOUT_MS = 2000;
/** Of the several servers a domain has, how many are asked. */
const SERVERS_ASKED = 3;
const NS = 2;
const SOA = 6;
const NO_SUCH_NAME = 3;
/** Says that an answer may take more than the 512 bytes of the first days. */
const LONGER_ANSWERS = Buffer.from([0, 0, 41, 0x04, 0xd0, 0, 0, 0, 0, 0, 0]);
/** More than a name can hold: what goes on for longer goes round in circles. */
const MAX_LABELS = 128;

const usual = new Resolver({ timeout: TIMEOUT_MS, tries: 2 });

/** Replaced in tests. */
export interface Asking {
  resolver?: { resolveNs(domain: string): Promise<string[]>; resolve4(host: string): Promise<string[]> };
  port?: number;
  timeoutMs?: number;
}

/** Which servers a domain was given, by those who answer for the domain above it. Null when none of them said. */
export async function delegatedTo(
  domain: string,
  { resolver = usual, port = 53, timeoutMs = TIMEOUT_MS }: Asking = {},
): Promise<string[] | null> {
  const labels = domain.split(".");
  let above: string[] = [];
  for (let left = 1; left < labels.length && above.length === 0; left += 1) {
    above = await resolver.resolveNs(labels.slice(left).join(".")).catch(() => []);
  }
  const asked = above.slice(0, SERVERS_ASKED).map(async (server) => {
    const [address] = await resolver.resolve4(server);
    const said = address === undefined ? null : await ask(address, port, domain, timeoutMs);
    if (said === null) {
      throw new Error(`${server} did not say which servers ${domain} uses`);
    }
    return said;
  });
  return Promise.any(asked).catch(() => null);
}

function ask(address: string, port: number, domain: string, timeoutMs: number): Promise<string[] | null> {
  const id = randomInt(0x10000);
  const socket = createSocket("udp4");
  return new Promise((resolve) => {
    const end = (said: string[] | null) => {
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.close();
      resolve(said);
    };
    const timer = setTimeout(end, timeoutMs, null);
    socket.once("error", () => end(null));
    socket.once("message", (message) => end(serversIn(message, id, domain)));
    socket.once("connect", () => socket.send(question(id, domain)));
    // Nothing gets in from any other address than the one it is connected to.
    socket.connect(port, address);
  });
}

/** Asks for the servers of a domain, and for what is known there only: it is not to be looked up elsewhere. */
export function question(id: number, domain: string): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(1, 10);
  const name = domain
    .split(".")
    .map((label) => Buffer.from(`${String.fromCharCode(label.length)}${label}`, "latin1"));
  return Buffer.concat([header, ...name, Buffer.from([0, 0, NS, 0, 1]), LONGER_ANSWERS]);
}

/** Empty when the domain has no server of its own. Null when this answer doesn't say. */
export function serversIn(message: Buffer, id: number, domain: string): string[] | null {
  try {
    const flags = message.readUInt16BE(2);
    const [isAnswer, isCut, code] = [(flags & 0x8000) !== 0, (flags & 0x0200) !== 0, flags & 0x000f];
    if (message.readUInt16BE(0) !== id || !isAnswer || isCut || (code !== 0 && code !== NO_SUCH_NAME)) {
      return null;
    }
    let at = 12;
    for (let left = message.readUInt16BE(4); left > 0; left -= 1) {
      at = readName(message, at).end + 4;
    }
    const servers = new Set<string>();
    let isLast = code === NO_SUCH_NAME;
    for (let left = message.readUInt16BE(6) + message.readUInt16BE(8); left > 0; left -= 1) {
      const { name, end } = readName(message, at);
      const type = message.readUInt16BE(end);
      const data = end + 10;
      if (type === NS && name === domain) {
        servers.add(readName(message, data).name);
      }
      // Whoever adds the page of its own zone has nothing further to send to.
      isLast ||= type === SOA;
      at = data + message.readUInt16BE(end + 8);
    }
    return servers.size > 0 || isLast ? [...servers].sort() : null;
  } catch {
    return null;
  }
}

/** A name, whose end can be a pointer to where the same letters were already written. */
function readName(message: Buffer, start: number): { name: string; end: number } {
  const labels: string[] = [];
  let at = start;
  let end: number | null = null;
  while (labels.length < MAX_LABELS) {
    const length = message.readUInt8(at);
    if (length === 0) {
      return { name: labels.join(".").toLowerCase(), end: end ?? at + 1 };
    }
    if (length >= 0xc0) {
      end ??= at + 2;
      const target = message.readUInt16BE(at) & 0x3fff;
      if (target >= at) {
        break;
      }
      at = target;
    } else {
      labels.push(message.toString("latin1", at + 1, at + 1 + length));
      at += 1 + length;
    }
  }
  throw new RangeError("A name without an end");
}

/**
 * Asks these servers themselves where names lead. Null for one they have no address for. When they don't
 * answer, on a network that lets nobody ask them, they are left alone from then on.
 */
export function atServers(nameServers: readonly string[]): Resolve {
  let opening: Promise<Resolver | null> | undefined;
  const open = async (): Promise<Resolver | null> => {
    const found = await Promise.all(
      nameServers.slice(0, SERVERS_ASKED).map((server) => usual.resolve4(server).catch(() => [])),
    );
    const addresses = found.flat();
    if (addresses.length === 0) {
      return null;
    }
    const servers = new Resolver({ timeout: TIMEOUT_MS, tries: 1 });
    servers.setServers(addresses);
    return servers;
  };
  return async (host) => {
    opening ??= open();
    const servers = await opening;
    if (servers === null) {
      return null;
    }
    const answer = await answerFrom(servers, host);
    if (answer === null) {
      opening = Promise.resolve(null);
      return null;
    }
    if (answer.addresses.length > 0) {
      return answer;
    }
    const [other] = await servers.resolveCname(host).catch(() => []);
    return other === undefined ? null : resolveHost(other);
  };
}
