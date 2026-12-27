import type { AttackWatchProblem, AttackWatchState } from "@opsifier/contract";
import { ATTACK_HISTORY_DAYS } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { runInDatabase as runInContainer, SUCCESS_MARKER } from "../databases/exec";
import { SharedRun } from "../nodes/shared-run";
import { trustedByProxy } from "./addresses";
import { readAlerts } from "./alerts";
import { keepEngine, LIST_PROGRAM, NO_RULES, removeEngine } from "./engine";
import { ENGINE_CONTAINER } from "./names";
import { addAlerts, forgetAlerts, newestAlertAt, setWatched, watchedSince } from "./repo";
import { VisitLog } from "./visits";

const DAY_MS = 86_400_000;
const LOOK_EVERY_MS = 60_000;
/** While it is on its way. */
const LOOK_AGAIN_MS = 5_000;
/** The first start fetches rules: until this long after, not answering is no failure yet. */
const STARTING_MS = 3 * 60_000;
/** CrowdSec fetches its rules when it starts. New holes are found every day. */
const RESTART_EVERY_MS = DAY_MS;
/** An attack is dated from its first request, and may have gone on for a while before it counted as one. */
const LOOK_BACK_MS = 15 * 60_000;
/**
 * The newest ones, when there are more: each comes with what was asked for, and an answer has to stay of a
 * size the panel can hold. A storm that sets off more than this in a minute is counted for less than it is.
 */
export const MAX_ALERTS_A_LOOK = 500;
const MAX_ANSWER_CHARS = 32 * 1024 * 1024;
const MAX_DETAIL_CHARS = 500;

const detailOf = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).trim().slice(-MAX_DETAIL_CHARS);

/**
 * Watching for attacks on this server, on the panel as on a node: what the proxy writes down is handed to
 * CrowdSec, and what CrowdSec would have blocked is kept to be shown. Nothing here stands between a visitor
 * and a site, so whatever goes wrong with it, the sites answer as before.
 */
export class AttackWatch {
  readonly visits: VisitLog;
  /** What the last Action about it was for, which only says something while that one is under way. */
  changing: "starting" | "stopping" | null = null;
  private readonly settling = new SharedRun(() => this.settle());
  private problem: AttackWatchProblem | null = null;
  /** When CrowdSec last answered, and since when it hasn't. */
  private lookedAt: number | null = null;
  private silentSince: number | null = null;
  private timer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(private readonly deps: AppDeps) {
    this.visits = new VisitLog(deps, () => trustedByProxy(deps));
  }

  boot(): void {
    if (watchedSince(this.deps.db) !== null) {
      this.goOn();
    }
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    await this.visits.stop();
    await this.settling.idle();
  }

  /** Has it start, and go on by itself from there. */
  turnOn(): void {
    const now = new Date(this.deps.now());
    setWatched(this.deps.db, now, now);
    this.goOn();
  }

  /** Leaves nothing behind: neither the program, nor its rules, nor what it saw. */
  async turnOff(): Promise<void> {
    setWatched(this.deps.db, null, new Date(this.deps.now()));
    clearTimeout(this.timer);
    await this.visits.stop();
    // What is under way may be putting it back, and sees that it is off the next time.
    await this.settling.idle();
    await removeEngine(this.deps);
    forgetAlerts(this.deps.db);
    this.problem = null;
    this.lookedAt = null;
    this.silentSince = null;
  }

  private goOn(): void {
    this.visits.start();
    this.look();
  }

  /** Looks once, for whoever needs it done before going on. */
  ensure(): Promise<void> {
    return this.settling.run();
  }

  private look(): void {
    clearTimeout(this.timer);
    void this.settling
      .run()
      .catch(() => undefined)
      .then(() => {
        clearTimeout(this.timer);
        if (!this.closed && watchedSince(this.deps.db) !== null) {
          const starting = this.lookedAt === null && this.problem === null;
          this.timer = setTimeout(() => this.look(), starting ? LOOK_AGAIN_MS : LOOK_EVERY_MS);
          this.timer.unref();
        }
      });
  }

  private async settle(): Promise<void> {
    const since = watchedSince(this.deps.db);
    if (this.closed || since === null) {
      return;
    }
    const now = this.deps.now();
    try {
      await keepEngine(this.deps, RESTART_EVERY_MS);
      await this.collect(since.getTime());
      this.lookedAt = now;
      this.silentSince = null;
      this.problem = null;
    } catch (error) {
      this.silentSince ??= now;
      const problem = await this.explain(error);
      if (problem.code === "no_download" || now - this.silentSince >= STARTING_MS) {
        if (this.problem === null) {
          this.deps.logger.warn({ err: error }, "Attacks are not being watched for on this server");
        }
        this.problem = problem;
        this.lookedAt = null;
      }
    }
  }

  private async collect(since: number): Promise<void> {
    const { db } = this.deps;
    const now = this.deps.now();
    const from = Math.max(since, this.lookedAt ?? newestAlertAt(db)?.getTime() ?? since) - LOOK_BACK_MS;
    const { ok, output } = await runInContainer(
      this.deps,
      ENGINE_CONTAINER,
      {
        command: ["/bin/sh", "-c", LIST_PROGRAM],
        env: [`SINCE=${Math.ceil((now - from) / 1000)}s`, `LIMIT=${MAX_ALERTS_A_LOOK}`],
        containerId: ENGINE_CONTAINER,
      },
      { maxOutputChars: MAX_ANSWER_CHARS },
    );
    if (!ok) {
      throw new Error("CrowdSec does not answer.");
    }
    const alerts = readAlerts(output.slice(0, output.lastIndexOf(SUCCESS_MARKER)));
    addAlerts(db, alerts, new Date(now - ATTACK_HISTORY_DAYS * DAY_MS));
  }

  /** What it said last tells more than that it doesn't answer. */
  private async explain(error: unknown): Promise<AttackWatchProblem> {
    const said: string[] = [];
    try {
      for await (const { line } of this.deps.docker.containerLogs(ENGINE_CONTAINER, { tail: 5 })) {
        said.push(line);
      }
    } catch {
      return { code: "no_download", detail: detailOf(error) };
    }
    if (said.includes(NO_RULES)) {
      return { code: "no_download", detail: null };
    }
    return { code: "failed", detail: said.length === 0 ? detailOf(error) : detailOf(said.join("\n")) };
  }

  /** How it goes here. */
  read(): { state: AttackWatchState; problem: AttackWatchProblem | null } {
    if (watchedSince(this.deps.db) === null) {
      return { state: "off", problem: null };
    }
    if (this.problem !== null) {
      return { state: "failed", problem: this.problem };
    }
    const { failure } = this.visits;
    if (failure !== null && this.deps.now() - failure.since >= LOOK_EVERY_MS) {
      return { state: "failed", problem: { code: "no_visits", detail: failure.message } };
    }
    return { state: this.lookedAt === null ? "starting" : "watching", problem: null };
  }
}

const watches = new WeakMap<AppDeps, AttackWatch>();

export function attackWatchOf(deps: AppDeps): AttackWatch {
  const known = watches.get(deps) ?? new AttackWatch(deps);
  watches.set(deps, known);
  return known;
}
