import { setTimeout as sleep } from "node:timers/promises";
import { MAIN_NODE } from "@opsifier/contract";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { AppError } from "../../core/errors";
import { certificateDesk } from "../dns/certificates";
import {
  carryOut,
  type MadeChange,
  type PlannedChange,
  planPoint,
  planUndo,
  secureHosts,
  waitForServers,
} from "../dns/change";
import { handOver } from "../dns/hand-over";
import { answeredNames, serversOf } from "../dns/names";
import { findChangeRow } from "../dns/repo";
import { withoutCertificate } from "../domains/service";
import { assertSameVersion, bringUpToDate } from "../nodes/exchange";
import { nodesOf } from "../nodes/manager";
import type { NodeRow } from "../nodes/repo";
import { siteRelaysOf } from "../site-relay/panel";
import { type DirectRow, dropDirectRow, findDirectRow, saveDirectRow } from "./repo";
import type { Probes } from "./visitors";

/** What a change of several names needs of its Action. Within another one, it is not the end of it. */
export type RunContext = Pick<ActionContext, "id" | "log" | "signal" | "commit"> & {
  phase: ActionContext["phase"];
};

type Planned = PlannedChange & { name: string };

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const list = (names: readonly string[]): string => names.join(", ");

/** Every server of the zones answers with what was written, and this panel's own servers follow. */
async function settle(
  deps: AppDeps,
  ctx: RunContext,
  made: ReadonlyArray<{ planned: Planned; change: MadeChange }>,
  server: string,
): Promise<void> {
  ctx.phase("dns-spread");
  await Promise.all(
    made.map(({ planned, change }) =>
      waitForServers(deps, { signal: ctx.signal, log: () => {} }, planned.looked.row, change.told),
    ),
  );
  ctx.phase("dns-serve");
  await siteRelaysOf(deps).refresh();
  const hosts = secureHosts(
    deps,
    made.flatMap(({ planned }) => planned.foreseen.affected),
    server,
  );
  if (hosts.length > 0) {
    await certificateDesk(deps, server).obtain([...new Set(hosts)], ctx);
  }
}

/**
 * Sends names straight to the server their sites are on. Each goes only once that server shows the
 * certificate their visitors see now, and one that can't go does not keep the others.
 */
export async function sendNames(
  deps: AppDeps,
  { node, names, actorEmail }: { node: NodeRow; names: readonly string[]; actorEmail: string | null },
  probes: Probes,
  ctx: RunContext,
): Promise<void> {
  const { db } = deps;
  const failed = new Map<string, string>();
  const fail = (name: string, why: string) => {
    failed.set(name, why);
    saveDirectRow(
      db,
      { name, nodeId: node.id },
      { problem: why, triedAt: new Date(deps.now()) },
      new Date(deps.now()),
    );
    ctx.log(`${name} stays on this panel's server: ${why}`);
  };

  ctx.phase("dns-check");
  const remote = nodesOf(deps).reach(node);
  assertSameVersion(deps, node);
  // It has to know who gets in before anybody comes straight to it.
  await bringUpToDate(deps, node, remote);
  const address = serversOf(deps).find((server) => server.node === node.name)?.address;
  if (address === undefined) {
    throw new Error(`Nobody knows the public address of ${node.name}.`);
  }
  let going: Planned[] = [];
  for (const name of names) {
    ctx.signal.throwIfAborted();
    try {
      const planned = await planPoint(deps, name, node.name);
      if (planned.looked.name.server !== MAIN_NODE) {
        throw new Error(`it no longer leads to this panel's server, so it was left alone.`);
      }
      going.push({ ...planned, name });
    } catch (error) {
      fail(name, reasonOf(error));
    }
  }

  ctx.phase("dns-certificates");
  going = await withCertificates(deps, ctx, { node, address, going, fail }, probes);
  if (going.length === 0) {
    throw new Error(`No name was sent to ${node.name}. The log above says why.`);
  }

  ctx.phase("dns-write");
  const made: Array<{ planned: Planned; change: MadeChange }> = [];
  for (const planned of going) {
    ctx.signal.throwIfAborted();
    const { name } = planned;
    try {
      const change = await carryOut(deps, ctx, planned, actorEmail);
      made.push({ planned, change });
      const now = new Date(deps.now());
      saveDirectRow(db, { name, nodeId: node.id }, { changeId: change.id, problem: null, triedAt: now }, now);
    } catch (error) {
      fail(name, reasonOf(error));
    }
  }
  if (made.length > 0) {
    await settle(deps, ctx, made, node.name);
  }
  if (failed.size > 0) {
    throw new Error(
      `${made.length} of ${names.length} names now lead straight to ${node.name}. ${list([...failed.keys()])} did not go: the log above says why.`,
    );
  }
}

/** Has the certificates of these names on the node, and leaves out those it does not show one for. */
async function withCertificates(
  deps: AppDeps,
  ctx: RunContext,
  {
    node,
    address,
    going,
    fail,
  }: {
    node: NodeRow;
    address: string;
    going: readonly Planned[];
    fail: (name: string, why: string) => void;
  },
  probes: Probes,
): Promise<Planned[]> {
  const hostsOf = ({ foreseen }: Planned) => secureHosts(deps, foreseen.affected, node.name);
  const hosts = [...new Set(going.flatMap(hostsOf))];
  // One that visitors have no certificate for now has nothing to lose: it gets its first one there.
  const without = new Set(await withoutCertificate(deps, hosts));
  const secured = hosts.filter((host) => !without.has(host));
  if (secured.length === 0) {
    return [...going];
  }
  const missing = new Set(await handOver(deps, secured, { from: MAIN_NODE, to: node.name }));
  const waiting = secured.filter((host) => !missing.has(host));
  ctx.log(
    `${node.name} has ${waiting.length} of ${secured.length} certificates. Making sure it shows them to visitors.`,
  );
  const deadline = performance.now() + probes.timing.serveLimitMs;
  let hidden = waiting;
  for (;;) {
    const shown = await Promise.all(hidden.map((host) => probes.serves(address, host)));
    hidden = hidden.filter((_, index) => shown[index] !== true);
    if (hidden.length === 0 || performance.now() >= deadline) {
      break;
    }
    await sleep(probes.timing.askEveryMs, undefined, { signal: ctx.signal });
  }
  return going.filter((planned) => {
    const own = hostsOf(planned);
    const absent = own.filter((host) => missing.has(host));
    const unseen = own.filter((host) => hidden.includes(host));
    if (absent.length > 0) {
      fail(
        planned.name,
        `the certificate of ${list(absent)} can't go along, since it also stands for names that stay here. Import one on ${node.name}.`,
      );
    } else if (unseen.length > 0) {
      fail(planned.name, `${node.name} does not show visitors the certificate of ${list(unseen)}.`);
    }
    return absent.length === 0 && unseen.length === 0;
  });
}

/** What brings a name back: the change that sent it there undone, or a record of its own when that won't do. */
async function planReturn(deps: AppDeps, { name, changeId }: DirectRow): Promise<Planned | null> {
  const change = changeId === null ? undefined : findChangeRow(deps.db, changeId);
  const isAnswered = answeredNames(deps.db).has(name);
  const here = serversOf(deps).find(({ node }) => node === MAIN_NODE)?.address;
  if (change !== undefined) {
    try {
      const planned = await planUndo(deps, change);
      if (!isAnswered || (here !== undefined && planned.foreseen.addresses?.includes(here) === true)) {
        return { ...planned, name };
      }
    } catch (error) {
      if (!isAnswered || !(error instanceof AppError) || error.code !== "dns_account_gone") {
        throw error;
      }
    }
  }
  // Nothing answers on it any more, and there is nothing of ours to take out.
  return isAnswered ? { ...(await planPoint(deps, name, MAIN_NODE)), name } : null;
}

/**
 * Has the visitors of names that led straight to a node come through this panel's server again. Answers
 * with when the last of those who looked one up before is sent here too.
 */
export async function bringNames(
  deps: AppDeps,
  { node, names, actorEmail }: { node: NodeRow; names: readonly string[]; actorEmail: string | null },
  ctx: RunContext,
): Promise<Date | null> {
  const { db } = deps;
  const failed: string[] = [];
  const fail = (name: string, error: unknown) => {
    failed.push(name);
    const why = reasonOf(error);
    const now = new Date(deps.now());
    saveDirectRow(db, { name, nodeId: node.id }, { problem: why, triedAt: now }, now);
    ctx.log(`${name} still leads to ${node.name}: ${why}`);
  };
  /** It is no longer ours to put back. What was chosen for it alone still counts. */
  const letGo = (name: string) => {
    if (findDirectRow(db, name)?.choice == null) {
      dropDirectRow(db, name);
    } else {
      saveDirectRow(db, { name, nodeId: node.id }, { changeId: null, problem: null }, new Date(deps.now()));
    }
  };

  ctx.phase("dns-check");
  const going: Planned[] = [];
  for (const name of names) {
    ctx.signal.throwIfAborted();
    const row = findDirectRow(db, name);
    if (row === undefined) {
      continue;
    }
    try {
      const planned = await planReturn(deps, row);
      if (planned === null) {
        letGo(name);
      } else {
        going.push(planned);
      }
    } catch (error) {
      fail(name, error);
    }
  }

  ctx.phase("dns-certificates");
  const affected = [...new Set(going.flatMap(({ foreseen }) => foreseen.affected))];
  const hosts = secureHosts(deps, affected, MAIN_NODE);
  try {
    const missing = await handOver(deps, hosts, { from: node.name, to: MAIN_NODE });
    if (missing.length > 0) {
      ctx.log(`This panel's server asks for the certificate of ${list(missing)} once they lead here.`);
    }
  } catch (error) {
    // The way back is open whatever happens to that server.
    ctx.log(`${node.name} did not hand over its certificates (${reasonOf(error)}).`);
  }

  const release = await siteRelaysOf(deps).expect(affected);
  const made: Array<{ planned: Planned; change: MadeChange }> = [];
  try {
    ctx.phase("dns-write");
    for (const planned of going) {
      ctx.signal.throwIfAborted();
      try {
        const change = await carryOut(deps, ctx, planned, actorEmail);
        made.push({ planned, change });
        letGo(planned.name);
      } catch (error) {
        fail(planned.name, error);
      }
    }
    if (made.length > 0) {
      await settle(deps, ctx, made, MAIN_NODE);
    }
  } finally {
    release();
  }
  if (failed.length > 0) {
    throw new Error(`${list(failed)} did not come back: the log above says why.`);
  }
  const settled = made.map(({ change }) => findChangeRow(db, change.id)?.settledAt?.getTime() ?? 0);
  return settled.length === 0 ? null : new Date(Math.max(...settled));
}
