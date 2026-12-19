import type { DependencyUpdateResult } from "@opsifier/contract";
import { AppError } from "../../../core/errors";
import { coreSet } from "./composer";
import type { Attempt, Manager } from "./manager";
import type { ProjectShell } from "./shell";
import { reasonOf } from "./text";
import { isNewer } from "./versions";

/** Time to put a project back as it was after the Action was cancelled, which is when it has no time left. */
const RESTORE_TIMEOUT_MS = 15 * 60_000;

/** One package to move, to the version the last check said it can reach. */
export interface PlannedUpdate {
  exact?: boolean;
  name: string;
  /** The version it was at then. */
  current: string;
  wanted: string;
  /** What to write in the manifest first. Null when it allows that version as it is. */
  range: string | null;
  development: boolean;
}

export interface UpdateOptions {
  manager: Manager;
  shellFor: (signal: AbortSignal) => ProjectShell;
  signal: AbortSignal;
  log: (line: string) => void;
  /** Keeps an update even when patches of the project's own no longer apply after it. */
  allowBrokenPatches: boolean;
}

export interface UpdateOutcome {
  results: DependencyUpdateResult[];
  /** What ended it before its last package: a cancellation, or a box that is gone. Null when nothing did. */
  stopped: unknown;
}

/** A project's manifest and lock file, as the last update that worked left them. */
class KeptFiles {
  private readonly kept = new Map<string, Buffer>();

  constructor(
    private readonly files: readonly string[],
    /** Kept as well by the projects that have them. */
    private readonly others: readonly string[],
  ) {}

  async keep(shell: ProjectShell): Promise<void> {
    for (const file of [...this.files, ...this.others]) {
      const content = await shell.read(file);
      if (content !== null) {
        this.kept.set(file, content);
      } else if (this.files.includes(file)) {
        throw new Error(`${file} could not be read.`);
      }
    }
  }

  /** Writes back those that changed, and says which had. */
  async putBack(shell: ProjectShell): Promise<string[]> {
    const changed: string[] = [];
    for (const [file, content] of this.kept) {
      const now = await shell.read(file);
      if (now === null || !now.equals(content)) {
        await shell.write(file, content);
        changed.push(file);
      }
    }
    return changed;
  }
}

/** Why a package is not where it was asked to be. */
interface Verdict {
  /** `failed` when its manager refused the update, `unchanged` when it accepted it and stayed short of it. */
  outcome: "failed" | "unchanged";
  reason: string | null;
  /** All its manager had to say about it, where the names of other packages are looked for. */
  said: string;
  /** The patches it was refused for. */
  brokenPatches: readonly string[];
}

/** Whether a text names a package, and not another one whose name merely contains it. */
const mentions = (text: string, name: string): boolean =>
  text.split(/[^A-Za-z0-9@/._~-]+/).some((word) => word === name || word.startsWith(`${name}@`));

const messageOf = (error: unknown): string =>
  reasonOf([error instanceof Error ? error.message : String(error)]) ?? "no reason given";

const lostWith = (patches: readonly string[]): string =>
  patches.length === 1
    ? `${patches[0]} no longer applies after this update, so the change it makes to a package would be lost.`
    : `These patches no longer apply after this update, so the changes they make to packages would be lost: ${patches.join(", ")}`;

/** An update that leaves one of the project's own patches without effect undoes a change made on purpose. */
function unlessLost(attempt: Attempt, lost: readonly string[]): Attempt {
  if (!attempt.ok || lost.length === 0) {
    return attempt;
  }
  const why = lost.flatMap((patch) => attempt.untriedPatches?.get(patch) ?? []);
  const reason = [lostWith(lost), ...why].join("\n");
  return { ok: false, reason, said: reason, unsettled: true, brokenPatches: lost };
}

/** Runs the updates of one project, and remembers the state each leaves it in. */
export function installationWarning(line: string): string | null {
  const message = line.trim().replace(/\s+/g, " ");
  if (
    !/\b(?:incorrect|unmet|missing|conflicting|unresolved) peer(?: dependency)?\b|\bpeer dep(?:endency)? (?:missing|conflict)|ERESOLVE overriding peer dependency|doesn.t (?:provide|satisfy)|YN00(?:02|60)|(?:failed to apply|cannot apply|could not apply|cannot be applied|does not apply).*patch|patch.*(?:failed|not applied|could not be applied|does not apply)/i.test(
      message,
    )
  )
    return null;
  return message
    .replace(
      /(?:https?|git\+https?):\/\/\S+|\b(?:password|token|secret|authorization|key)\s*[:=].*/gi,
      "[redacted]",
    )
    .slice(0, 400);
}

class UpdateRun {
  private readonly warnings = new Set<string>();
  private yarnSkippedInstall = false;
  private readonly baseline = new Set<string>();
  private readonly review = new Map<string, string[]>();
  private readonly files: KeptFiles;
  private readonly shell: ProjectShell;
  private readonly first = new Map<string, string>();
  private readonly now = new Map<string, string>();
  private readonly verdicts = new Map<string, Verdict>();
  /** How many updates changed the project so far. */
  private moves = 0;
  /** The patches of the project's own that don't apply as it stands. */
  private broken: ReadonlySet<string> = new Set();
  /** Those each package that was updated anyway left behind. */
  private readonly lost = new Map<string, readonly string[]>();

  constructor(
    private readonly plans: readonly PlannedUpdate[],
    private readonly options: UpdateOptions,
  ) {
    const shell = options.shellFor(options.signal);
    const observe = (line: string) => {
      if (
        options.manager.id === "yarn" &&
        this.first.size === 0 &&
        /^(?:success )?Already up-to-date\.?$/i.test(line.trim())
      )
        this.yarnSkippedInstall = true;
      const message = installationWarning(line);
      if (message) this.warnings.add(message);
    };
    this.shell = Object.create(shell);
    this.shell.run = async (command) => {
      const result = await shell.run(command, observe);
      for (const line of result.tail) observe(line);
      return result;
    };
    const { manifest, otherFiles = [] } = options.manager;
    this.files = new KeptFiles([manifest, this.shell.lock], otherFiles);
  }

  async run(): Promise<UpdateOutcome> {
    let stopped: unknown = null;
    try {
      await this.files.keep(this.shell);
      await this.prepare();
      await this.readVersions(this.shell);
      for (const { name, current } of this.plans) {
        this.first.set(name, this.now.get(name) ?? current);
      }
      await this.updateAll();
    } catch (error) {
      stopped = error;
      if (this.options.signal.aborted && this.first.size > 0) {
        // An update can have ended well just as it was cancelled.
        await this.readVersions(this.lastingShell()).catch(() => {});
      }
    }
    return { results: this.plans.map((plan) => this.resultOf(plan)), stopped };
  }

  private async prepare(): Promise<void> {
    const { manager, log, signal } = this.options;
    if (manager.prepare === undefined) {
      return;
    }
    const { ok, reason, brokenPatches = [] } = await manager.prepare(this.shell, log);
    if (!ok) {
      signal.throwIfAborted();
      throw new Error(`Nothing was updated: the project can't be installed in this box as it is.\n${reason}`);
    }
    for (const warning of this.warnings) this.baseline.add(warning);
    this.broken = new Set(brokenPatches);
    if (brokenPatches.length > 0) {
      log(`  These patches already don't apply: ${brokenPatches.join(", ")}`);
    }
  }

  private async updateAll(): Promise<void> {
    const drupal =
      this.options.manager.id === "composer" ? this.plans.filter((p) => coreSet.has(p.name)) : [];
    if (drupal.some((p) => !this.hasReached(p))) await this.attempt(drupal);
    const ordinary = this.plans.filter((p) => !drupal.includes(p));
    const left = () => ordinary.filter((plan) => !this.hasReached(plan));
    /** How far the project had moved when each package was last tried on its own. */
    const triedAt = new Map<string, number>();
    const tryAlone = async (plan: PlannedUpdate) => {
      // Another package may have brought it along.
      if (!this.hasReached(plan)) {
        await this.attempt([plan]);
        triedAt.set(plan.name, this.moves);
      }
    };

    for (const plan of ordinary) {
      await tryAlone(plan);
    }
    // What held one back may have moved since. A patch suits one version, whatever else moves.
    for (const plan of left()) {
      const heldByPatch = (this.verdicts.get(plan.name)?.brokenPatches.length ?? 0) > 0;
      if (!heldByPatch && (triedAt.get(plan.name) ?? 0) < this.moves) {
        await tryAlone(plan);
      }
    }
    for (const group of this.entangled(left())) {
      await this.attempt(group);
    }
  }

  /**
   * Two packages can each need the other's new version first, and only ever move in one step. These are
   * the groups of those held back by one another, as far as their manager's words tell: put with them, a
   * package that can't be downloaded would hold back the whole group.
   */
  private entangled(left: readonly PlannedUpdate[]): PlannedUpdate[][] {
    const saidOf = ({ name }: PlannedUpdate) => this.verdicts.get(name)?.said ?? "";
    const isBoundTo = (a: PlannedUpdate, b: PlannedUpdate): boolean =>
      mentions(saidOf(a), b.name) || mentions(saidOf(b), a.name) || (saidOf(a) === "" && saidOf(b) === "");
    const groups: PlannedUpdate[][] = [];
    for (const plan of left) {
      const bound = groups.filter((group) => group.some((other) => isBoundTo(plan, other)));
      groups.splice(0, groups.length, ...groups.filter((group) => !bound.includes(group)), [
        ...bound.flat(),
        plan,
      ]);
    }
    return groups.filter((group) => group.length > 1);
  }

  private hasReached({ name, wanted, exact }: PlannedUpdate): boolean {
    const version = this.now.get(name);
    return version !== undefined && (version === wanted || (!exact && isNewer(version, wanted)));
  }

  private async readVersions(shell: ProjectShell): Promise<void> {
    const names = this.plans.map(({ name }) => name);
    for (const [name, version] of await this.options.manager.versions(shell, names)) {
      this.now.set(name, version);
    }
  }

  /** Updates one package, or several in one step, or puts the project back as it was. */
  private async attempt(group: readonly PlannedUpdate[]): Promise<void> {
    const { manager, signal, log } = this.options;
    const names = group.map(({ name }) => name).join(", ");
    log(
      group.length === 1
        ? `Updating ${names} to ${group[0]?.wanted}`
        : `Updating ${names} in one step, in case each needs the others`,
    );
    const before = new Map(this.now);
    this.warnings.clear();
    let changed = await this.change(group);
    // A patch with a known filename already has its own refusal, reason and explicit override.
    let warnings = [...this.warnings].filter(
      (w) =>
        !this.baseline.has(w) &&
        !(changed.brokenPatches?.length && /\bpatch\b/i.test(w) && !/\bpeer\b/i.test(w)),
    );
    // Yarn can skip linking during preparation, so a silent install says nothing about old peers.
    // Use the rollback to measure the same lock. Retry at most once, only if all warnings predate us.
    let restored = false;
    if (changed.ok && warnings.length && this.yarnSkippedInstall && !signal.aborted) {
      this.yarnSkippedInstall = false;
      this.warnings.clear();
      await this.restore(true);
      restored = true;
      signal.throwIfAborted();
      for (const warning of this.warnings) this.baseline.add(warning);
      warnings = warnings.filter((w) => !this.baseline.has(w));
      if (!warnings.length) return this.attempt(group);
    }
    if (changed.ok && warnings.length) {
      warnings = warnings.slice(0, 30);
      for (const p of group) this.review.set(p.name, warnings);
      changed = { ...changed, ok: false, unsettled: true, reason: `Needs review:\n${warnings.join("\n")}` };
    }
    const lost = (changed.brokenPatches ?? []).filter((patch) => !this.broken.has(patch));
    const attempt = this.options.allowBrokenPatches ? changed : unlessLost(changed, lost);
    if (!attempt.ok) {
      if (!signal.aborted) {
        this.refuse(group, attempt);
        log("  It could not be updated:");
        this.quote(attempt.reason);
      }
      if (!restored) await this.restore(attempt.unsettled === true);
      signal.throwIfAborted();
      log("  The project is as it was before");
      return;
    }
    if (changed.brokenPatches !== undefined) {
      this.broken = new Set(changed.brokenPatches);
    }
    if (lost.length > 0) {
      for (const { name } of group) {
        this.lost.set(name, lost);
      }
      log(`  To be made again, as they no longer apply: ${lost.join(", ")}`);
    }
    await this.files.keep(this.shell);
    await this.readVersions(this.shell);
    if (group.some(({ name }) => this.now.get(name) !== before.get(name))) {
      this.moves += 1;
    }
    for (const plan of group) {
      await this.conclude(plan, manager);
    }
  }

  private async change(group: readonly PlannedUpdate[]): Promise<Attempt> {
    try {
      const attempt = await this.options.manager.update(this.shell, group);
      if (!attempt.ok) return attempt;
      const pinned = this.plans.filter((p) => p.exact && (group.includes(p) || this.hasReached(p)));
      if (pinned.length) {
        const installed = await this.options.manager.versions(
          this.shell,
          pinned.map((p) => p.name),
        );
        for (const p of pinned)
          if (installed.get(p.name) !== p.wanted)
            return {
              ok: false,
              unsettled: true,
              reason: `Expected ${p.name}@${p.wanted}. The installed version did not match.`,
            };
      }
      return attempt;
    } catch (error) {
      // There is nothing to put back in a box that is gone.
      if (error instanceof AppError) {
        throw error;
      }
      return { ok: false, reason: messageOf(error), unsettled: true };
    }
  }

  private refuse(group: readonly PlannedUpdate[], { reason, said = "", brokenPatches = [] }: Attempt): void {
    // Refused with others as well, a package keeps the reason it was refused for on its own. Unless
    // nothing but a patch stands in the way of them all.
    if (
      group.length === 1 ||
      brokenPatches.length > 0 ||
      group.some((p) => coreSet.has(p.name) || this.review.has(p.name))
    ) {
      for (const { name } of group) {
        this.verdicts.set(name, { outcome: "failed", reason, said, brokenPatches });
      }
    }
  }

  private quote(reason: string | null): void {
    for (const line of reason?.split("\n") ?? []) {
      this.options.log(`    ${line}`);
    }
  }

  /** Says where an update that worked left a package, which can be short of what was asked. */
  private async conclude(plan: PlannedUpdate, manager: Manager): Promise<void> {
    const { log } = this.options;
    const version = this.now.get(plan.name) ?? plan.current;
    if (this.hasReached(plan)) {
      this.review.delete(plan.name);
      log(`  ${plan.name} is at ${version}`);
      return;
    }
    const reason = await manager.explain(this.shell, plan.name, plan.wanted);
    this.verdicts.set(plan.name, { outcome: "unchanged", reason, said: reason ?? "", brokenPatches: [] });
    log(`  ${manager.label} kept ${plan.name} at ${version}${reason === null ? "" : ":"}`);
    this.quote(reason);
  }

  private lastingShell(): ProjectShell {
    return this.options.shellFor(AbortSignal.timeout(RESTORE_TIMEOUT_MS));
  }

  /**
   * Some managers write the lock file first and install from it next, so a package that can't be
   * downloaded leaves behind a lock file that every later update would stumble on.
   */
  private async restore(unsettled: boolean): Promise<void> {
    const { manager, signal } = this.options;
    const shell = signal.aborted ? this.lastingShell() : this.shell;
    const changed = await this.files.putBack(shell);
    // Only the lock file says what is installed. Installing again runs the project's own scripts too.
    if (!changed.includes(shell.lock) && !unsettled) {
      return;
    }
    const { ok, reason } = await manager.reinstall(shell);
    if (!ok) {
      throw new Error(
        `${manager.manifest} and ${shell.lock} are back as they were, but the packages they name could not be installed again: ${reason}`,
      );
    }
  }

  private resultOf(plan: PlannedUpdate): DependencyUpdateResult {
    const { name, wanted, current } = plan;
    const from = this.first.get(name) ?? current;
    const to = this.now.get(name) ?? from;
    const verdict = this.hasReached(plan) ? undefined : this.verdicts.get(name);
    const stayed = this.hasReached(plan) ? "unchanged" : (verdict?.outcome ?? "skipped");
    const left = (this.lost.get(name) ?? []).filter((patch) => this.broken.has(patch));
    return {
      name,
      from,
      wanted,
      to,
      outcome: from === to ? stayed : "updated",
      reason: verdict?.reason ?? null,
      ...(this.review.has(name) ? { review: this.review.get(name) } : {}),
      brokenPatches: [...(verdict?.brokenPatches ?? []), ...left],
    };
  }
}

/**
 * Updates packages one by one, so that one that can't move doesn't hold the others back. Each either
 * moves, along with whatever it needs, or leaves the project as it found it.
 */
export const updatePackages = (
  plans: readonly PlannedUpdate[],
  options: UpdateOptions,
): Promise<UpdateOutcome> => new UpdateRun(plans, options).run();
