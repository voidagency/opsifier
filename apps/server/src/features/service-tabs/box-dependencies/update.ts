import type { DependencyUpdateResult } from "@opsifier/contract";
import { AppError } from "../../../core/errors";
import type { Attempt, Manager } from "./manager";
import type { ProjectShell } from "./shell";
import { reasonOf } from "./text";
import { isNewer } from "./versions";

/** Time to put a project back as it was after the Action was cancelled, which is when it has no time left. */
const RESTORE_TIMEOUT_MS = 15 * 60_000;

/** One package to move, to the version the last check said it can reach. */
export interface PlannedUpdate {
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
}

export interface UpdateOutcome {
  results: DependencyUpdateResult[];
  /** What ended it before its last package: a cancellation, or a box that is gone. Null when nothing did. */
  stopped: unknown;
}

/** A project's manifest and lock file, as the last update that worked left them. */
class KeptFiles {
  private readonly kept = new Map<string, Buffer>();

  constructor(private readonly files: readonly string[]) {}

  async keep(shell: ProjectShell): Promise<void> {
    for (const file of this.files) {
      const content = await shell.read(file);
      if (content === null) {
        throw new Error(`${file} could not be read.`);
      }
      this.kept.set(file, content);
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
}

/** Whether a text names a package, and not another one whose name merely contains it. */
const mentions = (text: string, name: string): boolean =>
  text.split(/[^A-Za-z0-9@/._~-]+/).some((word) => word === name || word.startsWith(`${name}@`));

const messageOf = (error: unknown): string =>
  reasonOf([error instanceof Error ? error.message : String(error)]) ?? "no reason given";

/** Runs the updates of one project, and remembers the state each leaves it in. */
class UpdateRun {
  private readonly files: KeptFiles;
  private readonly shell: ProjectShell;
  private readonly first = new Map<string, string>();
  private readonly now = new Map<string, string>();
  private readonly verdicts = new Map<string, Verdict>();
  /** How many updates changed the project so far. */
  private moves = 0;

  constructor(
    private readonly plans: readonly PlannedUpdate[],
    private readonly options: UpdateOptions,
  ) {
    this.shell = options.shellFor(options.signal);
    this.files = new KeptFiles([options.manager.manifest, this.shell.lock]);
  }

  async run(): Promise<UpdateOutcome> {
    let stopped: unknown = null;
    try {
      await this.files.keep(this.shell);
      await this.readVersions(this.shell);
      for (const { name, current } of this.plans) {
        this.first.set(name, this.now.get(name) ?? current);
      }
      await this.updateAll();
    } catch (error) {
      stopped = error;
      if (this.options.signal.aborted) {
        // An update can have ended well just as it was cancelled.
        await this.readVersions(this.lastingShell()).catch(() => {});
      }
    }
    return { results: this.plans.map((plan) => this.resultOf(plan)), stopped };
  }

  private async updateAll(): Promise<void> {
    const left = () => this.plans.filter((plan) => !this.hasReached(plan));
    /** How far the project had moved when each package was last tried on its own. */
    const triedAt = new Map<string, number>();
    const tryAlone = async (plan: PlannedUpdate) => {
      // Another package may have brought it along.
      if (!this.hasReached(plan)) {
        await this.attempt([plan]);
        triedAt.set(plan.name, this.moves);
      }
    };

    for (const plan of this.plans) {
      await tryAlone(plan);
    }
    // What held one back may have moved since.
    for (const plan of left()) {
      if ((triedAt.get(plan.name) ?? 0) < this.moves) {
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

  private hasReached({ name, wanted }: PlannedUpdate): boolean {
    const version = this.now.get(name);
    return version !== undefined && (version === wanted || isNewer(version, wanted));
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
    const attempt = await this.change(group);
    if (!attempt.ok) {
      if (!signal.aborted) {
        this.refuse(group, attempt);
      }
      await this.restore(attempt.unsettled === true);
      signal.throwIfAborted();
      log("  It could not be updated. The project is as it was before");
      return;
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
      return await this.options.manager.update(this.shell, group);
    } catch (error) {
      // There is nothing to put back in a box that is gone.
      if (error instanceof AppError) {
        throw error;
      }
      return { ok: false, reason: messageOf(error), unsettled: true };
    }
  }

  private refuse(group: readonly PlannedUpdate[], { reason, said = "" }: Attempt): void {
    // Refused with others as well, a package keeps the reason it was refused for on its own.
    if (group.length === 1 && group[0] !== undefined) {
      this.verdicts.set(group[0].name, { outcome: "failed", reason, said });
    }
  }

  /** Says where an update that worked left a package, which can be short of what was asked. */
  private async conclude(plan: PlannedUpdate, manager: Manager): Promise<void> {
    const { log } = this.options;
    const version = this.now.get(plan.name) ?? plan.current;
    if (this.hasReached(plan)) {
      log(`  ${plan.name} is at ${version}`);
      return;
    }
    const reason = await manager.explain(this.shell, plan.name, plan.wanted);
    this.verdicts.set(plan.name, { outcome: "unchanged", reason, said: reason ?? "" });
    log(`  ${manager.label} kept ${plan.name} at ${version}${reason === null ? "" : ":"}`);
    for (const line of reason?.split("\n") ?? []) {
      log(`    ${line}`);
    }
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
    return {
      name,
      from,
      wanted,
      to,
      outcome: from === to ? stayed : "updated",
      reason: verdict?.reason ?? null,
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
