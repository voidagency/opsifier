import { BlockList, isIP } from "node:net";
import { allowlistKind, isProtectedPurpose } from "@opsifier/contract";
import { eq, isNotNull, or } from "drizzle-orm";
import type { DbHandle } from "../../core/db";
import { directNames, nodeServices, nodes } from "../../core/db/schema";
import type { LinkRelay } from "../../core/link/protocol";
import { LINGER_MS, sentAway } from "../dns/repo";
import { heldRelay } from "../site-relay/node-routes";
import { type ProtectionState, readProtection } from "./repo";

type SharedGate = NonNullable<LinkRelay["gate"]>;

/** What a proxy behind another one, or in a container, can take any visitor for. */
const INSIDE = [
  ["0.0.0.0", 8, "ipv4"],
  ["10.0.0.0", 8, "ipv4"],
  ["100.64.0.0", 10, "ipv4"],
  ["127.0.0.0", 8, "ipv4"],
  ["169.254.0.0", 16, "ipv4"],
  ["172.16.0.0", 12, "ipv4"],
  ["192.168.0.0", 16, "ipv4"],
  ["::1", 128, "ipv6"],
  ["fc00::", 7, "ipv6"],
  ["fe80::", 10, "ipv6"],
] as const;

/** Whether an address or a range has none of those in it. */
function isOutside(value: string): boolean {
  const [address = "", bits] = value.split("/");
  const family = isIP(address) === 6 ? "ipv6" : "ipv4";
  if (isIP(address) === 0) {
    return false;
  }
  const own = new BlockList();
  own.addSubnet(address, bits === undefined ? (family === "ipv6" ? 128 : 32) : Number(bits), family);
  return !INSIDE.some(([start, length, kind]) => {
    const inside = new BlockList();
    inside.addSubnet(start, length, kind);
    return kind === family && (inside.check(address, family) || own.check(start, family));
  });
}

/**
 * Whether names of a node lead straight to it, or are about to, by what was decided on this panel. So does
 * one that did until a moment ago: some of its visitors are still sent there, and gave this password before.
 */
function takesVisitors(db: DbHandle, nodeId: string, now: number): boolean {
  const node = db
    .select({ on: nodes.directVisitors, system: nodes.system })
    .from(nodes)
    .where(eq(nodes.id, nodeId))
    .get();
  const address = node?.system?.serverIp ?? null;
  return (
    node?.on === true ||
    db
      .select({ nodeId: directNames.nodeId })
      .from(directNames)
      .where(or(isNotNull(directNames.changeId), eq(directNames.choice, "direct")))
      .all()
      .some((row) => row.nodeId === nodeId) ||
    (address !== null && sentAway(db, address, new Date(now - LINGER_MS)).size > 0)
  );
}

/**
 * What a node has to ask its visitors for, once they no longer come through this server: the password they
 * know, with what this server lets through without it on that node's services. An address of a private
 * network stays out of it: it says something else there. Null when there is nothing to share.
 */
export function gateFor(db: DbHandle, nodeId: string, now: number): SharedGate | null {
  const { purpose, users, allowlist } = readProtection(db);
  if (!isProtectedPurpose(purpose) || !takesVisitors(db, nodeId, now)) {
    return null;
  }
  const there = new Set(
    db
      .select({ project: nodeServices.projectName, service: nodeServices.name })
      .from(nodeServices)
      .where(eq(nodeServices.nodeId, nodeId))
      .all()
      .map(({ project, service }) => `${project}/${service}`),
  );
  return {
    users: users.map(({ id, username, passwordHash }) => ({ id, username, passwordHash })),
    allowlist: allowlist
      .filter(
        ({ project, service, kind, value }) =>
          there.has(`${project}/${service}`) && (kind !== "ip" || isOutside(value)),
      )
      .map(({ createdAt: _, ...entry }) => entry),
  };
}

const EPOCH = new Date(0).toISOString();

/**
 * On a node: its own password and exemptions, with those its panel shares for the names that lead straight
 * here. A server that asks for no password goes on asking for none. Two people of one name each keep their
 * own password, and the panel's comes last: of two for one name, Traefik goes by that one.
 */
export function withShared(own: ProtectionState, gate: LinkRelay["gate"]): ProtectionState {
  if (gate == null || !isProtectedPurpose(own.purpose)) {
    return own;
  }
  return {
    ...own,
    users: [...own.users, ...gate.users.map((user) => ({ ...user, createdAt: EPOCH }))],
    allowlist: [
      ...own.allowlist,
      ...gate.allowlist.flatMap(({ kind, ...entry }) => {
        const known = allowlistKind.safeParse(kind);
        return known.success ? [{ ...entry, kind: known.data, createdAt: EPOCH }] : [];
      }),
    ],
  };
}

/** What visitors of this server are asked for, wherever it was decided. */
export const protectionInForce = (db: DbHandle): ProtectionState =>
  withShared(readProtection(db), heldRelay(db)?.gate);
