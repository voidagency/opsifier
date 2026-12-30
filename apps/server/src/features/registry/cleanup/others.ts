import { setTimeout as sleep } from "node:timers/promises";
import type { SilentServers } from "@opsifier/contract";
import { z } from "zod";
import type { AppDeps } from "../../../core/context";
import { serviceUnavailable } from "../../../core/errors";
import {
  LINK_PREFIX,
  type LinkImageUse,
  linkImageUses,
  MAX_IMAGE_USES_BYTES,
} from "../../../core/link/protocol";
import { hasJoined, nodesOf } from "../../nodes/manager";
import { ownServerName } from "../../nodes/panel-server";
import { listNodeRows, type NodeRow } from "../../nodes/repo";
import { Memo } from "../memo";
import { usesHere } from "./uses";

/** What the other servers of the panel need from any registry, and those that did not say. */
export interface Others {
  uses: readonly LinkImageUse[];
  silent: SilentServers;
}

const TIMEOUT_MS = 20_000;

/** What one server needs. Null when it did not say, which is not the same as nothing. */
interface Said {
  /** Null for the panel's own server. */
  nodeId: string | null;
  name: string;
  uses: LinkImageUse[] | null;
}

async function askNode(deps: AppDeps, node: NodeRow): Promise<Said> {
  const said = { nodeId: node.id, name: node.name };
  const remote = nodesOf(deps).find(node.id);
  if (remote?.connectedNow !== true) {
    return { ...said, uses: null };
  }
  try {
    const path = `${LINK_PREFIX}/image-uses`;
    const limits = { timeoutMs: TIMEOUT_MS, maxBytes: MAX_IMAGE_USES_BYTES };
    return { ...said, uses: (await remote.client.json(linkImageUses, { path, ...limits })).uses };
  } catch (error) {
    deps.logger.warn({ err: error, node: node.id }, "A node did not say which images it uses");
    return { ...said, uses: null };
  }
}

async function askOwn(deps: AppDeps): Promise<Said> {
  const said = { nodeId: null, name: ownServerName(deps) ?? "the panel's server" };
  try {
    return { ...said, uses: await usesHere(deps) };
  } catch (error) {
    deps.logger.warn({ err: error }, "Could not tell which images this server uses");
    return { ...said, uses: null };
  }
}

/** What every server of the panel needs. */
export interface Everybody {
  askedAt: number;
  said: readonly Said[];
}

async function askAll(deps: AppDeps): Promise<Everybody> {
  const askedAt = deps.now();
  const nodes = listNodeRows(deps.db).filter(hasJoined);
  return { askedAt, said: await Promise.all([askOwn(deps), ...nodes.map((node) => askNode(deps, node))]) };
}

/** Somebody who changes a rule and looks again asks for the same. */
const ASKED_KEPT_MS = 60_000;
const asked = new WeakMap<AppDeps, Memo<Everybody>>();

/** Asks every server of the panel what it needs, unless that was done less than `withinMs` ago. */
export function askEverybody(deps: AppDeps, withinMs = 0): Promise<Everybody> {
  const memo = asked.get(deps) ?? new Memo<Everybody>(ASKED_KEPT_MS, deps.now);
  asked.set(deps, memo);
  return memo.get("everybody", () => askAll(deps), withinMs);
}

/** What is left of it for one server, which knows better than anybody what it runs itself. */
export function othersOf({ said }: Everybody, nodeId: string | null): Others {
  const others = said.filter((server) => server.nodeId !== nodeId);
  const names = others.filter(({ uses }) => uses === null).map(({ name }) => name);
  return { uses: others.flatMap(({ uses }) => uses ?? []), silent: { count: names.length, names } };
}

/** For how long a node goes by what its panel told it. */
const TOLD_KEPT_MS = 10 * 60_000;
const told = new WeakMap<AppDeps, { at: number; others: Others }>();

/** On a node: what its panel says of the others, who said it `agoMs` ago. */
export function holdOthers(deps: AppDeps, others: Others, agoMs: number): void {
  told.set(deps, { at: deps.now() - agoMs, others });
}

function toldWithin(deps: AppDeps, ms: number): Others | null {
  const held = told.get(deps);
  return held !== undefined && deps.now() - held.at < ms ? held.others : null;
}

/** What the others need, as this server knows it. A node hears it from its panel, and has to before it is asked. */
export async function readOthers(deps: AppDeps): Promise<Others> {
  return deps.config.link === null
    ? othersOf(await askEverybody(deps, ASKED_KEPT_MS), null)
    : (toldWithin(deps, TOLD_KEPT_MS) ?? { uses: [], silent: { count: 1, names: [] } });
}

/** How old what the others need may be when something is deleted by it. */
const FRESH_MS = 30_000;
/** One that says nothing may only be starting again, and is waited for before the rest is left as it is. */
const PATIENCE_MS = 60_000;

/**
 * What the others need by now, to delete what they don't. A node can't ask them: its panel tells it again for
 * as long as it cleans up (`CleanupSchedule`).
 */
export async function othersNow(deps: AppDeps, signal: AbortSignal): Promise<Others> {
  const patience = Math.min(PATIENCE_MS, deps.rollout.timeoutMs);
  const until = performance.now() + patience;
  for (let within = FRESH_MS; ; within = 0) {
    signal.throwIfAborted();
    const others =
      deps.config.link === null
        ? othersOf(await askEverybody(deps, within), null)
        : toldWithin(deps, FRESH_MS);
    if (others?.silent.count === 0) {
      return others;
    }
    if (performance.now() >= until) {
      throw serviceUnavailable(
        "registry_uses_unknown",
        "A server of this panel does not say any more which images it uses. The rest stays.",
      );
    }
    await sleep(patience / 10, undefined, { signal });
  }
}

/** Tells a node what the others need, and with `clean`, to go by the rules of its registries at once. */
export async function tellNode(
  deps: AppDeps,
  node: NodeRow,
  everybody: Everybody,
  clean: boolean,
): Promise<void> {
  const { uses, silent } = othersOf(everybody, node.id);
  await nodesOf(deps)
    .reach(node)
    .client.json(z.undefined(), {
      method: "POST",
      path: `${LINK_PREFIX}/image-uses`,
      body: { uses, silent: silent.names, clean, agoMs: Math.max(0, deps.now() - everybody.askedAt) },
      timeoutMs: TIMEOUT_MS,
    });
}

const lastTold = new WeakMap<AppDeps, Map<string, Everybody>>();

/** Before a node is asked what its registry would clean up, or to do it: only the panel can ask the others. */
export async function prepareNode(deps: AppDeps, node: NodeRow): Promise<void> {
  const everybody = await askEverybody(deps, ASKED_KEPT_MS);
  const known = lastTold.get(deps) ?? new Map<string, Everybody>();
  lastTold.set(deps, known);
  if (known.get(node.id) === everybody) {
    return;
  }
  try {
    await tellNode(deps, node, everybody, false);
    known.set(node.id, everybody);
  } catch (error) {
    // It then says that nobody told it, and takes nothing away.
    deps.logger.warn({ err: error, node: node.id }, "Could not tell a node which images the others use");
  }
}
