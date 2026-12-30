import type { AppDeps } from "../../../core/context";
import { listNodeServices } from "../../nodes/directory";
import { nodesOf } from "../../nodes/manager";
import { SharedRun } from "../../nodes/shared-run";
import { findProject } from "../../projects/repo";
import { readPairs } from "../copies/pairs";
import type { ServerId } from "../copies/servers";
import type { StoredShare } from "../spec";
import {
  isFor,
  type KnownRegistry,
  keepElsewhere,
  keepPasswordsLeft,
  knownRegistry,
  ownRegistries,
  passwordsLeft,
  printOf,
  registriesElsewhere,
  servicesPasswords,
} from "./known";
import type { ToldRegistry } from "./operations";
import { tryOn } from "./servers";

const EVERY_MS = 5 * 60_000;

const isRegistry = ({ summary }: { summary: { type: string } }): boolean => summary.type === "registry";

/**
 * Keeps this panel up to date with the registries of its nodes: where they answer, which projects they are
 * open to and the password of those projects' services. The nodes hear of all of them in turn with the rest of
 * what they have to know. What a node said last stays while it is away.
 */
export class RegistryKeeper {
  private readonly rounds = new SharedRun(() => this.round());
  private timer: NodeJS.Timeout | undefined;
  private unsubscribe: Array<() => void> = [];
  /** How often each node was heard out of turn, about a registry it had just changed. */
  private readonly heard = new Map<string, number>();

  constructor(private readonly deps: AppDeps) {}

  start(): void {
    const run = (): void => this.runSoon();
    const nodes = nodesOf(this.deps);
    this.timer = setInterval(run, EVERY_MS);
    this.timer.unref();
    this.unsubscribe = [nodes.onConnected(run), nodes.onChanged(run), nodes.onRoutes(run)];
  }

  stop(): void {
    clearInterval(this.timer);
    for (const unsubscribe of this.unsubscribe) {
      unsubscribe();
    }
  }

  /** Resolves once every node that answers was asked, after this was called. */
  run(): Promise<void> {
    return this.rounds.run();
  }

  /**
   * A server that was just removed from this panel knew what the services sign in with, and could have kept
   * it: each registry whose password it can have been told gets another, as soon as its own server answers.
   */
  serverLeft(): void {
    const { db } = this.deps;
    const told = servicesPasswords(this.deps).map(printOf);
    keepPasswordsLeft(db, [...passwordsLeft(db), ...told], new Date(this.deps.now()));
    this.runSoon();
  }

  /** Has every server that can be reached know at once which registry has a place that changed hands. */
  async tellAll(): Promise<void> {
    try {
      await this.run();
      await Promise.allSettled(
        nodesOf(this.deps)
          .connected()
          .map((remote) => remote.sync()),
      );
    } catch (error) {
      this.deps.logger.warn({ err: error }, "Could not tell the servers which registry has a place now");
    }
  }

  runSoon(): void {
    this.run().catch((error: unknown) => {
      this.deps.logger.warn({ err: error }, "Could not go through the registries of the nodes");
    });
  }

  /**
   * Has a server change one of its registries, and takes in what it says of that one then. Two changes can cross
   * on their way back, and only the node knows which came last: it is asked again then.
   */
  async change<T extends { registry: ToldRegistry | null } | null>(
    server: ServerId,
    ask: () => Promise<T>,
  ): Promise<T> {
    const before = server === null ? undefined : this.heard.get(server);
    const answer = await ask();
    const registry = answer?.registry ?? null;
    if (server === null || registry === null) {
      return answer;
    }
    if (this.heard.get(server) === before) {
      this.heard.set(server, (before ?? 0) + 1);
      this.keep(new Map([[server, [registry]]]), false);
    } else {
      this.runSoon();
    }
    return answer;
  }

  private async round(): Promise<void> {
    const { deps } = this;
    const asked = [
      ...new Set(
        listNodeServices(deps.db)
          .filter(isRegistry)
          .map(({ nodeId }) => nodeId),
      ),
    ];
    const before = new Map(this.heard);
    const answers = new Map<string, readonly ToldRegistry[]>();
    await Promise.all(
      asked.map(async (node) => {
        const answer = await tryOn(deps, node, "tell", {});
        if (answer !== null) {
          answers.set(node, answer.registries);
        }
      }),
    );
    // One can wait for another, and its node have changed a registry meanwhile: what it said then is newer.
    const current = [...answers].filter(([node]) => this.heard.get(node) === before.get(node));
    this.keep(new Map(current), true);
    await this.dropGone();
    await this.renewLeft();
  }

  /**
   * A node is believed about the services this panel lists under it and no other, and an address another
   * registry had first stays that one's: whoever holds a node could else have the images of another taken
   * from its own. `whole`: each answer is all a node has.
   */
  private keep(answers: ReadonlyMap<string, readonly ToldRegistry[]>, whole: boolean): void {
    const { deps } = this;
    const listed = new Map(
      listNodeServices(deps.db)
        .filter(isRegistry)
        .map((row) => [row.serviceId, row]),
    );
    const before = registriesElsewhere(deps);
    const copies = readPairs(deps.db);
    const told = [...answers].flatMap(([node, registries]) =>
      registries.map((registry) => ({ ...registry, node })),
    );
    const isReplaced = ({ id, node }: KnownRegistry): boolean =>
      told.some((one) => one.id === id && one.node === node) || (whole && answers.has(node ?? ""));
    const known = new Map<string, KnownRegistry>();
    for (const registry of [...before.filter((one) => !isReplaced(one)), ...told]) {
      const row = listed.get(registry.id);
      if (row !== undefined && row.nodeId === registry.node) {
        known.set(
          registry.id,
          knownRegistry.parse({
            ...registry,
            project: row.projectName,
            service: row.name,
            // Which one copies another is decided here, and a copy opens nothing: whatever it says itself, and
            // whatever it said while it had the place, for one that is lost.
            ...(copies.has(registry.id) ? { addresses: [], shares: [], password: null } : {}),
          }),
        );
      }
    }
    const taken = new Set(ownRegistries(deps).flatMap(({ addresses }) => addresses.map(({ host }) => host)));
    // Those heard of first come first, and so keep the addresses they have.
    const order = [...known.values()].sort(
      (one, other) => rankOf(before, one.id) - rankOf(before, other.id) || one.id.localeCompare(other.id),
    );
    const kept = order.map((registry) => {
      const addresses = registry.addresses.filter(({ host }) => !taken.has(host));
      for (const { host } of addresses) {
        taken.add(host);
      }
      return { ...registry, addresses };
    });
    if (keepElsewhere(deps, deps.db, kept, new Date(deps.now()))) {
      nodesOf(deps).changed();
    }
  }

  /** Every registry, with the server it is on. */
  private all(): Array<{ server: ServerId; registry: KnownRegistry }> {
    const { deps } = this;
    return [
      ...ownRegistries(deps).map((registry) => ({ server: null, registry })),
      ...registriesElsewhere(deps).map((registry) => ({ server: registry.node, registry })),
    ];
  }

  /**
   * What a removed server knew stops working. One whose own server is away waits for the next round, and changes
   * nothing until then: whoever hears of a change here asks for a round.
   */
  private async renewLeft(): Promise<void> {
    const { deps } = this;
    const left = passwordsLeft(deps.db);
    if (left.length === 0) {
      return;
    }
    const waiting = new Set<string>();
    let isRenewed = false;
    for (const { server, registry } of this.all()) {
      const spent = registry.password === null ? null : printOf(registry.password);
      if (spent === null || !left.includes(spent)) {
        continue;
      }
      const answer = await this.change(server, () =>
        tryOn(deps, server, "renew", { id: registry.id, spent }),
      );
      if (answer === null) {
        waiting.add(spent);
      } else {
        isRenewed = true;
      }
    }
    const done = left.filter((print) => !waiting.has(print));
    if (done.length > 0) {
      // Read again: another server can have left meanwhile, with a password that was new by then.
      const still = passwordsLeft(deps.db).filter((print) => !done.includes(print));
      keepPasswordsLeft(deps.db, still, new Date(deps.now()));
    }
    if (isRenewed) {
      nodesOf(deps).changed();
    }
  }

  /** What was open to a project goes with it, wherever the registry is. */
  private async dropGone(): Promise<void> {
    const { deps } = this;
    for (const { server, registry } of this.all()) {
      const gone = registry.shares.filter(
        (share): share is StoredShare & { project: string } =>
          share.project !== null && !isFor(share, findProject(deps.db, share.project)),
      );
      if (gone.length === 0) {
        continue;
      }
      const shares = gone.map(({ project, since }) => ({ project, since }));
      await this.change(server, () => tryOn(deps, server, "drop", { id: registry.id, shares }));
    }
  }
}

const rankOf = (before: readonly KnownRegistry[], id: string): number => {
  const rank = before.findIndex((one) => one.id === id);
  return rank === -1 ? before.length : rank;
};

const keepers = new WeakMap<AppDeps, RegistryKeeper>();

export function registryKeeperOf(deps: AppDeps): RegistryKeeper {
  const known = keepers.get(deps) ?? new RegistryKeeper(deps);
  keepers.set(deps, known);
  return known;
}

export function stopKeepingRegistries(deps: AppDeps): void {
  keepers.get(deps)?.stop();
  keepers.delete(deps);
}
