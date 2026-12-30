import type {
  RegistryCleanup,
  RegistryCleanupPreview,
  RegistryCleanupRun,
  RegistryCleanupSettings,
  RegistryTagFamilies,
  SilentServers,
} from "@opsifier/contract";
import type { ActionContext, ActionRow } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { conflict } from "../../../core/errors";
import { formatSize } from "../../server/disk";
import type { ServiceTarget } from "../../services/service";
import { readerOf } from "../reader";
import {
  answered,
  keyOf,
  listRegistries,
  type RegistryRecord,
  refuseCopy,
  refuseWhileHeld,
  requireRegistry,
  targetOf,
} from "../record";
import { RegistryUnreachableError } from "../transport";
import { type Others, readOthers } from "./others";
import { describePlan, familiesOf, fingerprintOfSettings, freedBy, listIdOf, namesOn, planOf } from "./plan";
import { goThrough, Readings, soon } from "./readings";
import {
  afterRun,
  changeCleanup,
  dayOf,
  isDue,
  isUnusual,
  isUnusualUntagged,
  nextRunAt,
  REGISTRY_CLEANUP_ACTION,
  stateOf,
} from "./settings";
import type { Stock } from "./versions";
import { byImage, deletePlanned, everyUse, type Gone } from "./work";

/** What was looked at, and what is to leave: by image, the names of its versions and of what has no tag. */
interface Planned {
  stock: Stock;
  names: ReadonlyMap<string, ReadonlySet<string>>;
}

/** What a run says of itself. The rest is the same for most of them. */
type Ended = Omit<RegistryCleanupRun, "at" | "silent" | "untagged"> &
  Partial<Pick<RegistryCleanupRun, "silent" | "untagged">>;

/** A list somebody was shown, for them to agree to that one and no other. */
interface Shown extends Planned {
  until: number;
  registry: string;
  settings: string;
}

const SHOWN_KEPT_MS = 60 * 60_000;
/** Each holds on to everything the registry had. */
const MOST_SHOWN = 5;
const NOBODY: SilentServers = { count: 0, names: [] };

/** Which servers there are is for whoever looks after them. */
const silentTo = ({ count, names }: SilentServers, seesServers: boolean): SilentServers => ({
  count,
  names: seesServers ? names : [],
});

/** Has the registries of one server go by their rules. */
export class RegistryCleaner {
  private readonly readings: Readings;
  private readonly shown = new Map<string, Shown>();

  constructor(private readonly deps: AppDeps) {
    this.readings = new Readings(deps);
  }

  describe(target: ServiceTarget, seesServers: boolean): RegistryCleanup {
    const record = requireRegistry(this.deps, target);
    const { cleanup } = record.spec.registry;
    const { rules, production, downloadedDays, untaggedDays, accepted, last, skippedDays } = cleanup;
    const next = nextRunAt(record, this.deps.now());
    return {
      rules,
      production,
      downloadedDays,
      untaggedDays,
      state: stateOf(cleanup),
      accepted,
      nextAt: next === null ? null : new Date(next).toISOString(),
      last: last === null ? null : { ...last, silent: silentTo(last.silent, seesServers) },
      skippedDays,
    };
  }

  /** Other rules take away something else than what somebody agreed to. */
  save(target: ServiceTarget, settings: RegistryCleanupSettings, actorEmail: string | undefined): void {
    const registry = requireRegistry(this.deps, target);
    refuseCopy(this.deps, registry);
    const before = registry.spec.registry.cleanup;
    if (fingerprintOfSettings(before) === fingerprintOfSettings(settings)) {
      return;
    }
    changeCleanup(this.deps, target, (cleanup) => ({
      ...cleanup,
      ...settings,
      accepted: null,
      stopped: false,
      skippedDays: 0,
    }));
    this.record(target, "Change the clean-up rules of", actorEmail);
  }

  /** Nothing leaves any more until somebody agrees to it again. */
  stop(target: ServiceTarget, actorEmail: string | undefined): void {
    const registry = requireRegistry(this.deps, target);
    if (registry.spec.registry.cleanup.accepted === null) {
      return;
    }
    refuseWhileHeld(this.deps, registry);
    changeCleanup(this.deps, target, (cleanup) => ({
      ...cleanup,
      accepted: null,
      stopped: false,
      skippedDays: 0,
    }));
    this.record(target, "Stop the clean-up of", actorEmail);
  }

  private record(target: ServiceTarget, what: string, actorEmail: string | undefined): void {
    const title = `${what} ${keyOf(target)}`;
    this.deps.actions.record({ type: "registry.cleanup-rules", title, ...target, actorEmail });
  }

  async families(target: ServiceTarget): Promise<RegistryTagFamilies> {
    const reading = this.readings.of(requireRegistry(this.deps, target));
    const stock = await answered(this.deps, target, () => soon(reading));
    return stock === null
      ? { status: "reading", read: reading.read, total: reading.total }
      : familiesOf(stock);
  }

  /** What rules would take away at this moment, saved or not. */
  async preview(
    target: ServiceTarget,
    settings: RegistryCleanupSettings,
    seesServers: boolean,
  ): Promise<RegistryCleanupPreview> {
    const { deps } = this;
    const reading = this.readings.of(requireRegistry(deps, target));
    const [stock, others] = await Promise.all([
      answered(deps, target, () => soon(reading)),
      readOthers(deps),
    ]);
    if (stock === null) {
      return { status: "reading", read: reading.read, total: reading.total };
    }
    const plan = planOf(stock, settings, await everyUse(deps, others), deps.now());
    const id = others.silent.count > 0 ? null : listIdOf(keyOf(target), settings, plan);
    if (id !== null) {
      this.remember(id, {
        stock,
        names: byImage(plan),
        until: deps.now() + SHOWN_KEPT_MS,
        registry: keyOf(target),
        settings: fingerprintOfSettings(settings),
      });
    }
    return { ...describePlan(stock, settings, plan), id, silent: silentTo(others.silent, seesServers) };
  }

  private remember(id: string, shown: Shown): void {
    // Put back last: the one that goes first is the one nobody has looked at for longest.
    this.shown.delete(id);
    this.shown.set(id, shown);
    for (const [other, { until }] of this.shown) {
      if (this.shown.size > MOST_SHOWN || this.deps.now() >= until) {
        this.shown.delete(other);
      }
    }
  }

  /** Somebody agrees to a list they were shown. It is done at once, and its rules are gone by every night. */
  async accept(target: ServiceTarget, list: string, actorEmail: string | undefined): Promise<ActionRow> {
    const { deps } = this;
    const record = requireRegistry(deps, target);
    refuseCopy(this.deps, record);
    const { registry } = record.spec;
    const shown = this.shown.get(list);
    const others = await readOthers(deps);
    if (
      shown === undefined ||
      deps.now() >= shown.until ||
      shown.registry !== keyOf(target) ||
      shown.settings !== fingerprintOfSettings(registry.cleanup) ||
      others.silent.count > 0
    ) {
      throw conflict(
        "registry_cleanup_outdated",
        "Something has changed since this list was made. Look at the new one, and agree to that.",
      );
    }
    const now = deps.now();
    changeCleanup(deps, target, (cleanup) => ({
      ...cleanup,
      accepted: { at: new Date(now).toISOString(), by: actorEmail ?? null },
      stopped: false,
      skippedDays: 0,
      untaggedAgreed: shown.stock.leftovers.length,
      day: dayOf(now),
    }));
    return this.enqueue(target, shown, actorEmail);
  }

  private enqueue(target: ServiceTarget, planned: Planned, actorEmail: string | undefined): ActionRow {
    return this.deps.actions.enqueue({
      type: REGISTRY_CLEANUP_ACTION,
      title: `Clean up ${keyOf(target)}`,
      ...target,
      actorEmail,
      run: (ctx) => this.clean(ctx, target, planned, actorEmail === undefined),
    });
  }

  private async clean(
    ctx: ActionContext,
    target: ServiceTarget,
    { stock, names }: Planned,
    atNight: boolean,
  ): Promise<void> {
    const gone: Gone = { versions: new Set(), untagged: new Set() };
    const conclude = (outcome: RegistryCleanupRun["outcome"]): number => {
      const [versions, untagged] = [gone.versions.size, gone.untagged.size];
      const freedBytes = freedBy(stock, new Set([...gone.versions, ...gone.untagged]));
      this.readings.forget(target);
      readerOf(this.deps).forget(target);
      this.finish(target, { outcome, versions, untagged, freedBytes }, atNight);
      return freedBytes;
    };
    try {
      await deletePlanned(this.deps, ctx, target, names, gone);
    } catch (error) {
      try {
        conclude("failed");
      } catch (unsaved) {
        this.deps.logger.warn({ err: unsaved, target }, "Could not note how a clean-up ended");
      }
      throw error;
    }
    const freed = conclude(gone.versions.size + gone.untagged.size === 0 ? "nothing" : "cleaned");
    const without = gone.untagged.size === 0 ? "" : `, and ${gone.untagged.size} without a tag`;
    ctx.log(
      `${gone.versions.size} versions deleted${without}. The registry gives back ${formatSize(freed)} at most, within about a day.`,
    );
  }

  private finish(target: ServiceTarget, ended: Ended, atNight: boolean): void {
    const run = { silent: NOBODY, untagged: 0, ...ended, at: new Date(this.deps.now()).toISOString() };
    changeCleanup(this.deps, target, (cleanup) => afterRun(cleanup, run, atNight));
  }

  /** For a night that ended before anything could be deleted: somebody hears of it when others follow. */
  private fail(target: ServiceTarget): void {
    try {
      this.finish(target, { outcome: "failed", versions: 0, freedBytes: 0 }, true);
    } catch (error) {
      // It was deleted meanwhile, or nothing can be saved at all.
      this.deps.logger.warn({ err: error, target }, "Could not note how a clean-up ended");
    }
  }

  hasDue(): boolean {
    return listRegistries(this.deps).some((record) => isDue(record, this.deps.now()));
  }

  /** Has each registry of this server go by its rules, those that have not today. */
  async cleanDue(others: Others): Promise<void> {
    const { deps } = this;
    for (const record of listRegistries(deps)) {
      if (!isDue(record, deps.now())) {
        continue;
      }
      const target = targetOf(record);
      try {
        changeCleanup(deps, target, (cleanup) => ({ ...cleanup, day: dayOf(deps.now()) }));
        await this.goByRules(record, others);
      } catch (error) {
        deps.logger.warn({ err: error, target }, "A registry could not go by its clean-up rules");
        this.fail(target);
      }
    }
  }

  /** `record` is the registry as it was before this night, which says when the last one was. */
  private async goByRules(record: RegistryRecord, others: Others): Promise<void> {
    const { deps } = this;
    const target = targetOf(record);
    const { cleanup } = record.spec.registry;
    const skip = (silent: SilentServers) =>
      this.finish(target, { outcome: "skipped", versions: 0, freedBytes: 0, silent }, true);
    if (others.silent.count > 0) {
      skip(others.silent);
      return;
    }
    let stock: Stock;
    try {
      stock = await goThrough(deps, record);
    } catch (error) {
      if (!(error instanceof RegistryUnreachableError)) {
        throw error;
      }
      deps.logger.info({ err: error, target }, "A registry did not answer, and was not cleaned up");
      skip(NOBODY);
      return;
    }
    const uses = await everyUse(deps, others).catch((error: unknown) => {
      deps.logger.warn({ err: error, target }, "Could not tell which images this server uses");
      return null;
    });
    if (uses === null) {
      skip({ count: 1, names: [] });
      return;
    }
    const now = deps.now();
    const plan = planOf(stock, cleanup, uses, now);
    const [versions, untagged] = [plan.leaving.length, plan.untagged.length];
    if (versions + untagged === 0) {
      this.finish(target, { outcome: "nothing", versions: 0, freedBytes: 0 }, true);
      return;
    }
    if (isUnusual(versions, stock.images, cleanup, now) || isUnusualUntagged(untagged, cleanup, now)) {
      const freedBytes = freedBy(stock, namesOn(plan));
      this.finish(target, { outcome: "stopped", versions, untagged, freedBytes }, true);
      return;
    }
    this.enqueue(target, { stock, names: byImage(plan) }, undefined);
  }
}

const cleaners = new WeakMap<AppDeps, RegistryCleaner>();

export function cleanerOf(deps: AppDeps): RegistryCleaner {
  const cleaner = cleaners.get(deps) ?? new RegistryCleaner(deps);
  cleaners.set(deps, cleaner);
  return cleaner;
}
