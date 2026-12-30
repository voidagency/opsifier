import { REGISTRY_PORT, type RegistryCopyProblem } from "@opsifier/contract";
import type { AppDeps } from "../../../core/context";
import { nodesOf } from "../../nodes/manager";
import { SharedRun } from "../../nodes/shared-run";
import type { StoredAddress, StoredStandby } from "../spec";
import { countOf, heldIn } from "./compare";
import { type Around, callOn, lookAround, type Placed } from "./servers";
import { isChangingPlaces, listSwitches } from "./switches";
import { takeUpSwitches, type Waits } from "./switching";
import { type Listing, MAX_WAYS } from "./wire";

const EVERY_MS = 5 * 60_000;
/** After a restart, the nodes and Docker's tasks have to come back first. */
const BOOT_GRACE_MS = 60_000;
const SWITCHES_EVERY_MS = 15_000;

/** The address images are pulled from: the main one, as anybody is shown it. */
export const mainAddress = (addresses: readonly StoredAddress[]): StoredAddress | null =>
  addresses.find(({ isPrimary }) => isPrimary) ?? addresses[0] ?? null;

/**
 * The ways from a copy to its original, the one to try first at the start. On one server that is a name it has
 * on the network of their project. Its other name there has a `_`, which a registry takes for no name of
 * another, and so has this one at times. Then, as from any other server, there are its addresses in HTTPS.
 */
export function waysTo(
  { project, service, server, addresses }: Placed,
  copy: Pick<Placed, "server">,
): string[] {
  const name = `${project}-${service}`;
  const isNear = server === copy.server && !name.includes("_");
  const secure = addresses.filter(({ https }) => https);
  const main = mainAddress(secure);
  const others = secure.filter((address) => address !== main);
  return [
    ...(isNear ? [`http://${name}:${REGISTRY_PORT}`] : []),
    ...[...(main === null ? [] : [main]), ...others].map(({ host }) => `https://${host}`),
  ].slice(0, MAX_WAYS);
}

/** What an original has, or what is in the way of knowing it. Without a `standby`, the last one stands. */
type Told =
  | { listing: Listing; standby: StoredStandby | null; problem: null }
  | { listing: null; standby: StoredStandby | null; problem: RegistryCopyProblem };

const SILENT: Told = { listing: null, standby: null, problem: "original-silent" };

/**
 * Keeps the copies of the registries of all the servers of a panel in step with their originals. Only the
 * panel can: neither of the two servers knows of the other. It carries lists, and no image goes through it.
 */
export class CopyKeeper {
  private readonly rounds = new SharedRun(() => this.round());
  /** Copies that were taking the place of their original when the panel stopped, or their server went. */
  private readonly switches = new SharedRun(() => takeUpSwitches(this.deps, this.waits));
  private readonly waits: Waits = new Map();
  private readonly known = new Map<string, Listing>();
  private timer: NodeJS.Timeout | undefined;
  private switchTimer: NodeJS.Timeout | undefined;
  private unsubscribe: () => void = () => {};

  constructor(private readonly deps: AppDeps) {}

  start(): void {
    const readyAt = this.deps.now() + BOOT_GRACE_MS;
    const run = (): void => {
      if (this.deps.now() >= readyAt) {
        this.runSoon();
      }
    };
    this.timer = setInterval(run, EVERY_MS);
    this.timer.unref();
    this.unsubscribe = nodesOf(this.deps).onConnected(() => {
      this.takeUpSoon();
      run();
    });
    // Nobody pushes to a registry whose switch was cut short: that does not wait for the next round.
    this.switchTimer = setInterval(() => this.takeUpSoon(), SWITCHES_EVERY_MS);
    this.switchTimer.unref();
    this.takeUpSoon();
  }

  private takeUpSoon(): void {
    this.takeUp().catch((error: unknown) => {
      this.deps.logger.warn({ err: error }, "Could not take up a switch that was cut short");
    });
  }

  /** Sees the switches that were cut short to their end, those whose servers can be asked now. */
  async takeUp(): Promise<void> {
    if (listSwitches(this.deps.db).length > 0) {
      await this.switches.run();
    }
  }

  stop(): void {
    clearInterval(this.timer);
    clearInterval(this.switchTimer);
    this.unsubscribe();
  }

  /** Goes through all of them now. Resolves once each knows what it lacks, or that it can't know. */
  run(): Promise<void> {
    return this.rounds.run();
  }

  runSoon(): void {
    this.run().catch((error: unknown) => {
      this.deps.logger.warn({ err: error }, "Could not go through the copies of the registries");
    });
  }

  /** How many versions an original had the last time it was read for its copies. */
  versionsOf(id: string): number | null {
    const listing = this.known.get(id);
    return listing === undefined ? null : countOf(heldIn(listing));
  }

  /**
   * Has a copy get what its original has at this moment, and answers with the mark of that, or with what is in
   * the way of knowing it. With `fresh`, nothing is gone by that was known before.
   */
  async bring(
    around: Around,
    original: Placed,
    copy: Placed,
    fresh = false,
  ): Promise<{ mark: string } | { problem: RegistryCopyProblem }> {
    const told = await this.read(original, fresh);
    if (told.listing === null) {
      return { problem: told.problem };
    }
    await this.feed(around, { id: original.id, original, copy, told });
    return { mark: told.listing.mark };
  }

  private async round(): Promise<void> {
    await this.takeUp();
    const around = await lookAround(this.deps, { known: true });
    const originals = new Set(
      around.registries.flatMap(({ id, copies }) => [
        ...(copies.length > 0 ? [id] : []),
        ...[around.originalOf(id)].filter((original) => original !== null),
      ]),
    );
    for (const id of [...this.known.keys()]) {
      if (!originals.has(id)) {
        this.known.delete(id);
      }
    }
    await Promise.all(
      [...originals].map(async (id) => {
        try {
          await this.keep(around, id);
        } catch (error) {
          this.deps.logger.warn(
            { err: error, registry: id },
            "Could not bring the copies of a registry up to date",
          );
        }
      }),
    );
  }

  private async keep(around: Around, id: string): Promise<void> {
    const original = around.find(id);
    const copies = around.copiesOf(id).filter(({ copyOf }) => copyOf?.serving === false);
    if (original !== undefined) {
      await this.letIn(around, original, copies);
    }
    const told = original?.answering === true && copies.length > 0 ? await this.read(original) : SILENT;
    await Promise.all(
      copies.map(async (copy) => {
        try {
          await this.feed(around, { id, original, copy, told });
        } catch (error) {
          this.deps.logger.info({ err: error, registry: copy.id }, "A copy could not be told what it lacks");
        }
      }),
    );
  }

  /** An original lets in its copies, and one that is no longer there no more. */
  private async letIn(around: Around, original: Placed, copies: readonly Placed[]): Promise<void> {
    const there = copies.flatMap(({ id, copyOf }) =>
      copyOf === null ? [] : [{ id, passwordHash: copyOf.passwordHash }],
    );
    // One on a server that says nothing is not gone for that.
    const away = around.isWhole ? [] : original.copies.filter(({ id }) => around.find(id) === undefined);
    const wanted = [...there, ...away].sort((one, other) => one.id.localeCompare(other.id));
    if (JSON.stringify(wanted) !== JSON.stringify(original.copies)) {
      await callOn(this.deps, original.server, "accounts", { id: original.id, copies: wanted });
    }
  }

  private async read({ id, server }: Pick<Placed, "id" | "server">, fresh = false): Promise<Told> {
    const known = this.known.get(id);
    const { db } = this.deps;
    const wasChangingPlaces = isChangingPlaces(db, id);
    try {
      const answer = await callOn(this.deps, server, "list", {
        id,
        known: known?.mark ?? null,
        fresh,
      });
      if (answer === null) {
        return SILENT;
      }
      // Its copies would take over with no address, or let nobody in, if it was lost right after this.
      const standby = wasChangingPlaces || isChangingPlaces(db, id) ? null : answer.standby;
      if (answer.hasTooMany) {
        return { listing: null, standby, problem: "too-many" };
      }
      if (answer.listing === null) {
        return SILENT;
      }
      const { mark, images } = answer.listing;
      const listing = images === null ? known : { mark, images };
      if (listing === undefined) {
        return SILENT;
      }
      this.known.set(id, listing);
      return { listing, standby, problem: null };
    } catch (error) {
      this.deps.logger.info({ err: error, registry: id }, "A registry did not say what it has");
      return SILENT;
    }
  }

  private async feed(
    around: Around,
    { id, original, copy, told }: { id: string; original: Placed | undefined; copy: Placed; told: Told },
  ): Promise<void> {
    const ways = original === undefined ? [] : waysTo(original, copy);
    const problem = ((): RegistryCopyProblem | null => {
      if (original === undefined) {
        return around.isWhole ? "original-gone" : "original-silent";
      }
      return told.problem ?? (ways.length === 0 ? "no-address" : null);
    })();
    const request = {
      id: copy.id,
      original: {
        id,
        project: original?.project ?? copy.copyOf?.project ?? "",
        service: original?.service ?? copy.copyOf?.service ?? "",
        ways,
      },
      problem,
      standby: told.standby,
    };
    const { listing } = told;
    const { needsListing } = await callOn(this.deps, copy.server, "follow", {
      ...request,
      listing: listing === null ? null : { mark: listing.mark, images: null },
    });
    if (needsListing && listing !== null) {
      await callOn(this.deps, copy.server, "follow", { ...request, listing });
    }
  }
}

const keepers = new WeakMap<AppDeps, CopyKeeper>();

export function keeperOf(deps: AppDeps): CopyKeeper {
  const known = keepers.get(deps) ?? new CopyKeeper(deps);
  keepers.set(deps, known);
  return known;
}

export function stopKeeping(deps: AppDeps): void {
  keepers.get(deps)?.stop();
  keepers.delete(deps);
}
