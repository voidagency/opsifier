import { DEFAULT_PRIVATE_PORT, MAIN_NODE } from "@opsifier/contract";
import { count, eq, max } from "drizzle-orm";
import type { DbHandle } from "../../core/db";
import { privateAddresses, projects, settings } from "../../core/db/schema";
import type { LinkNetwork } from "../../core/link/protocol";
import type { ServerId } from "../project-move/repo";
import { getSetting, putSetting } from "../system/repo";
import { LAST_NUMBER, privateAddress } from "./names";

/** On the panel's own server: the UDP port the others look for it on. */
const PORT_SETTING = "private_network_port";
/** On a node: what its panel last said of the network. */
export const NETWORK_SETTING = "link_network";

/** What services first heard of from one node can have. It names them itself, and could name new ones for ever. */
const MAX_PER_NODE = 4096;

/** The address of a server, given the first time it is asked for. Null when there is none left to give. */
export const serverAddress = (db: DbHandle, server: ServerId): string | null =>
  addressOf(db, server ?? MAIN_NODE, null);

/** The same for a service, and the server that says it has it. */
export const serviceAddress = (
  db: DbHandle,
  { id, server }: { id: string; server: ServerId },
): string | null => addressOf(db, id, server);

function addressOf(db: DbHandle, owner: string, node: string | null): string | null {
  const known = db
    .select({ number: privateAddresses.number })
    .from(privateAddresses)
    .where(eq(privateAddresses.owner, owner))
    .get();
  if (known !== undefined) {
    return privateAddress(known.number);
  }
  const given = db
    .select({ last: max(privateAddresses.number) })
    .from(privateAddresses)
    .get()?.last;
  const ofNode =
    node === null
      ? 0
      : db.select({ n: count() }).from(privateAddresses).where(eq(privateAddresses.node, node)).get()?.n;
  if ((given ?? 0) >= LAST_NUMBER || (ofNode ?? 0) >= MAX_PER_NODE) {
    return null;
  }
  const { number } = db
    .insert(privateAddresses)
    .values({ owner, node })
    .returning({ number: privateAddresses.number })
    .get();
  return privateAddress(number);
}

export function mainPort(db: DbHandle): number {
  const port = getSetting(db, PORT_SETTING);
  return typeof port === "number" ? port : DEFAULT_PRIVATE_PORT;
}

export const saveMainPort = (db: DbHandle, port: number, now: Date): void =>
  putSetting(db, PORT_SETTING, port, now);

/** The projects whose services call each other from one server to another. */
export const networkedProjects = (db: DbHandle): string[] =>
  db
    .select({ name: projects.name })
    .from(projects)
    .where(eq(projects.privateNetwork, true))
    .orderBy(projects.name)
    .all()
    .map(({ name }) => name);

export const isNetworked = (db: DbHandle, project: string): boolean =>
  db.select({ on: projects.privateNetwork }).from(projects).where(eq(projects.name, project)).get()?.on ===
  true;

export function setNetworked(db: DbHandle, project: string, on: boolean, now: Date): void {
  db.update(projects).set({ privateNetwork: on, updatedAt: now }).where(eq(projects.name, project)).run();
}

/** On a node: keeps what its panel says of the network, in the place of what it said before. */
export function holdNetwork(db: DbHandle, network: LinkNetwork | null, now: Date): void {
  if (network === null) {
    db.delete(settings).where(eq(settings.key, NETWORK_SETTING)).run();
  } else {
    putSetting(db, NETWORK_SETTING, network, now);
  }
}

/** On a node: the part its panel last gave it. Null for none. */
export const heldNetwork = (db: DbHandle): LinkNetwork | null =>
  (getSetting(db, NETWORK_SETTING) as LinkNetwork | null | undefined) ?? null;
