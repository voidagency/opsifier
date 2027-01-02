import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  type ActionEntry,
  type ActionOrigin,
  type ActionStatus,
  type ActionStreamEvent,
  actionsTopic,
  actionTopic,
  isDeploymentAction,
  resourceName,
} from "@opsifier/contract";
import { and, desc, eq, inArray, isNull, lt, notInArray } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { Logger } from "pino";
import { type Db, isDatabaseFailure, type StorageHealth } from "../db";
import { actions } from "../db/schema";
import { conflict, notFound, serviceUnavailable } from "../errors";
import { LineRedactor, Redactor, redactLines } from "../tools/redact";
import { ActionLogFile, readLogTail } from "./log-file";
import { PANEL_ACTION_TYPES, panelRefusal, serviceRefusal } from "./policy";
import { type ActionSource, currentSource, runAs } from "./source";

export type ActionRow = typeof actions.$inferSelect;

export const MAX_GLOBAL_CONCURRENCY = 4;
const DEFAULT_MAX_LOG_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_CHARS = 2000;

/** How many of the newest Actions are kept, with their logs. */
export const RETAINED_ACTIONS = 1000;
const RETENTION_INTERVAL_MS = 60 * 60 * 1000;
/** How many a node may add before its oldest go, without waiting for the next hour. */
const MIRRORED_BEFORE_PRUNING = 100;

const RESTARTED_WHILE_RUNNING = "The panel restarted while this action was running.";
const RESTARTED_DURING_DEPLOYMENT =
  "The panel stopped before it could record how this deployment ended. Check the service, and deploy again if it isn't what you expect.";
const RESTARTED_WHILE_QUEUED = "The panel restarted before this action could start.";
const SHUT_DOWN = "The panel shut down while this action was running.";
const SHUT_DOWN_QUEUED = "The panel shut down before this action could start.";
const SIMULATED = "Simulated: this panel runs on its simulated Docker driver, so nothing here is real.";

/** Only failures attributed to the panel lifecycle are eligible for an automatic read retry. */
export function interruptedByRestart(row: ActionRow): boolean {
  return (
    row.status === "failed" &&
    row.error !== null &&
    // What the work left behind may be said after it.
    [RESTARTED_WHILE_RUNNING, RESTARTED_WHILE_QUEUED, SHUT_DOWN, SHUT_DOWN_QUEUED].some((reason) =>
      row.error?.startsWith(reason),
    )
  );
}

export interface ActionContext {
  readonly id: string;
  /** Appends to the action's log and streams to anyone watching. Never throws. */
  log(line: string): void;
  /** Aborted when the action is cancelled. Pass it to everything that can block. */
  readonly signal: AbortSignal;
  /** Names the step under way, with a short key the interface has words for. */
  phase(name: string): void;
  /**
   * For the kinds of work that outlive this process: restarting the panel into another version, and a
   * script left running in its container when the panel shuts down. Once `run` returns, the row stays
   * `running` and nothing more can be queued, until the next start finds the row through
   * {@link ActionEngine.claimInterrupted} and concludes it.
   */
  handOver(): void;
  /**
   * The work can no longer be cancelled: what it set out to do is done, and only its tidying up is left.
   * It then ends as it ends, whatever was asked meanwhile.
   */
  commit(): void;
}

export type ActionRun = (ctx: ActionContext) => void | Promise<void>;

export interface HeldService {
  projectName: string;
  serviceName: string;
}

/** Why the signal of an Action that {@link EnqueueInput.yields} was aborted, when nobody cancelled it. */
class GaveWay extends Error {
  override readonly name = "AbortError";

  constructor() {
    super("The panel is about to restart into another version.");
  }
}

/** Whether an Action was stopped for the panel to restart: whoever asked for its work still wants it done. */
export const gaveWay = (signal: AbortSignal): boolean => signal.reason instanceof GaveWay;

/** Why the signal of an Action was aborted by a panel that stops, whatever it is stopped for. */
class ShuttingDown extends Error {
  override readonly name = "AbortError";

  constructor() {
    super("The panel is shutting down.");
  }
}

/** Whether an Action was cut short by the panel stopping, and by nobody who wanted it to end. */
export const wasShutDown = (signal: AbortSignal): boolean => signal.reason instanceof ShuttingDown;

export interface EnqueueInput {
  type: string;
  title: string;
  projectName?: string;
  serviceName?: string;
  actorEmail?: string;
  /**
   * Other services this work needs to itself, such as the databases it may have to put back. It starts
   * once each of them is free too, and nothing else starts on any of them until it ends.
   */
  holds?: readonly HeldService[];
  /**
   * A lane of its own, for work that has waited its turn somewhere else: it takes none of the places other
   * Actions share, and two Actions of one lane never run together.
   */
  lane?: string;
  /**
   * For work that can take long and that its feature does again by itself: rather than keep the panel from
   * restarting into another version, it is stopped as soon as that is asked, as {@link gaveWay} tells. So is all
   * that a program does in a sandbox, which is there to be tried again.
   */
  yields?: boolean;
  run: ActionRun;
  /**
   * Marks work that one more run of would change nothing about, like a deployment. A request that
   * finds such an Action of its own type still waiting on the same service gets that row back instead
   * of adding another. The waiting Action does the work of both, and `join` receives its `run` and
   * returns what it should run from now on, so that what this request asked for is not lost.
   */
  join?: (waiting: ActionRun) => ActionRun;
}

/** An Action of a node, as it stands there. What a deployment put in place is only known on that node. */
export type MirroredAction = Omit<ActionRow, "seq" | "node" | "ephemeral" | "deployment">;

const FINAL_STATUSES: ReadonlySet<string> = new Set(["succeeded", "failed", "cancelled", "uncertain"]);

export type RecordInput = Omit<EnqueueInput, "run" | "join" | "holds"> & {
  status?: "succeeded" | "failed";
  error?: string;
};

export interface ActionPublisher {
  publish(topic: string, payload: unknown): void;
}

/** What an Action is, and one of the services it needs, its own or another it holds. */
type Guarded = Pick<EnqueueInput, "type" | "projectName" | "serviceName">;

/** Says why something can't be queued now, or can't begin, or null. Asked in the tick it would do so. */
export type ActionGuard = (input: Guarded) => Error | null;

/** What an Action's output has to hide, depending on what it is about. */
export type ActionRedaction = (scope: Pick<ActionRow, "projectName" | "serviceName">) => Redactor;

export interface ActionEngineOptions {
  db: Db;
  actionsDir: string;
  publisher: ActionPublisher;
  logger: Logger;
  /** Holds new work back while the panel cannot record it, and says when that has been fixed. */
  storage: StorageHealth;
  now?: () => number;
  maxGlobalConcurrency?: number;
  maxLogBytes?: number;
  maxReadBytes?: number;
  /** True on the simulated Docker driver: every log then says that none of it was real. */
  simulated?: boolean;
}

export interface ActionLogView {
  log: string;
  logTruncated: boolean;
  /** Stream events numbered up to this are already part of `log`. */
  logSeq: number;
}

/** How an Action ended, kept here while the database will not take it. */
interface HeldOutcome {
  status: ActionStatus;
  error: string | null;
  finishedAt: Date;
  logTruncated: boolean;
}

interface Job {
  id: string;
  type: string;
  title: string;
  /** `project/service`, or null for the bounded pool of service-less actions. */
  key: string | null;
  /** Every service it has to itself while it runs, its own first. */
  services: readonly string[];
  /** What the guards are asked about, itself first, then each service it holds. */
  guarded: readonly Guarded[];
  yields: boolean;
  run: ActionRun;
  join: EnqueueInput["join"];
  /** How many later requests this one is also doing the work of. */
  joined: number;
  /** Who asked for it, the first of them first, which is who a nested Action is on behalf of too. */
  sources: [ActionSource, ...ActionSource[]];
  handedOver: boolean;
  /** Past the point where cancelling would undo anything. */
  committed: boolean;
  controller: AbortController;
  log: ActionLogFile | null;
  done: Promise<void>;
  resolveDone: () => void;
}

/** Rows from before origins were recorded: a person if one was named, otherwise the panel. */
function originOf(row: ActionRow): ActionOrigin {
  return row.origin ?? (row.actorEmail === null ? "system" : "session");
}

/** The API shape of a row. Timestamps become ISO strings. */
export function toActionEntry(row: ActionRow): ActionEntry {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    status: row.status as ActionStatus,
    projectName: row.projectName,
    serviceName: row.serviceName,
    actorEmail: row.actorEmail,
    origin: originOf(row),
    originDetail: row.originDetail,
    hasLog: row.hasLog,
    node: row.node,
    phase: row.phase,
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    error: row.error,
  };
}

function describeError(error: unknown, redactor: Redactor): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactor.apply(message || "The action failed.").slice(0, MAX_ERROR_CHARS);
}

function stamp(now: number, text: string): string {
  return `[${new Date(now).toISOString()}] ${text}`;
}

function describeHeldOutcome({ status, error }: HeldOutcome): string {
  const ended =
    status === "succeeded"
      ? "It finished without an error"
      : status === "cancelled"
        ? "It was cancelled"
        : `It ended with: ${error ?? "no details"}`;
  return `The panel could not record how this ended, because its storage is failing. ${ended}, but that is not saved yet and will be once storage is fixed.`;
}

/**
 * Runs Actions one per service in FIFO order, and service-less Actions up to a fixed pool.
 * Rows are the record of what happened, the in-memory jobs only carry what cannot be stored:
 * the `run` closures, which is why nothing can resume across a restart.
 */
export class ActionEngine {
  private readonly db: Db;
  private readonly actionsDir: string;
  private readonly publisher: ActionPublisher;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly maxGlobalConcurrency: number;
  private readonly maxLogBytes: number;
  private readonly maxReadBytes: number;
  private readonly simulated: boolean;
  private readonly storage: StorageHealth;

  private readonly queue: Job[] = [];
  private readonly running = new Map<string, Job>();
  private readonly busyServices = new Set<string>();
  private globalRunning = 0;
  private stopping = false;
  /** Set once the panel has been told to replace itself: nothing can start any more. */
  private handedOver: Job | null = null;
  private retentionTimer: NodeJS.Timeout | undefined;
  private redaction: ActionRedaction | undefined;
  private isEphemeral: (projectName: string) => boolean = () => false;
  private readonly guards: ActionGuard[] = [];
  private readonly startGuards: ActionGuard[] = [];
  private readonly interruptedClaims: Array<(row: ActionRow) => boolean> = [];
  private readonly explanations: Array<(row: ActionRow) => string | null> = [];
  private readonly finishListeners = new Set<(row: ActionRow) => void>();
  private readonly elsewhereListeners = new Set<(row: ActionRow) => void>();
  /** What {@link recover} concluded, until {@link tellInterrupted}. */
  private interrupted: ActionRow[] = [];
  private readonly announceListeners = new Set<(row: ActionRow) => void>();
  /** Copied from each node since its oldest last went. */
  private readonly mirrored = new Map<string, number>();
  /** Outcomes the database refused. The row still says `running`, so {@link current} is what is shown. */
  private readonly heldOutcomes = new Map<string, HeldOutcome>();

  constructor(options: ActionEngineOptions) {
    this.db = options.db;
    this.actionsDir = options.actionsDir;
    this.publisher = options.publisher;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.maxGlobalConcurrency = options.maxGlobalConcurrency ?? MAX_GLOBAL_CONCURRENCY;
    this.maxLogBytes = options.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
    this.maxReadBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
    this.simulated = options.simulated ?? false;
    this.storage = options.storage;
    mkdirSync(this.actionsDir, { recursive: true, mode: 0o700 });
    this.storage.onRecovered(() => {
      this.recordHeldOutcomes();
      this.pump();
    });
  }

  /** Everything an Action writes passes through this, so that no feature can forget a secret. */
  redactWith(redaction: ActionRedaction): void {
    this.redaction = redaction;
  }

  /**
   * Adds what an Action left behind, for those that `explain` knows, to the error of one that a stop of the panel
   * cut short. Call it as a feature registers: the next start concludes them before anything else.
   */
  explainInterrupted(explain: (row: ActionRow) => string | null): void {
    this.explanations.push(explain);
  }

  /** A failure to explain is worth a log line, but never worth losing how the Action ended. */
  private withExplanation(reason: string, id: string): string {
    try {
      const row = this.db.select().from(actions).where(eq(actions.id, id)).get();
      for (const explain of row === undefined ? [] : this.explanations) {
        const more = explain(row as ActionRow);
        if (more !== null) {
          return `${reason} ${more}`;
        }
      }
    } catch (error) {
      this.logger.warn({ err: error, actionId: id }, "Could not work out what an action left behind");
    }
    return reason;
  }

  /** Tells which projects have a date to go, whose Actions are counted apart when the oldest are forgotten. */
  countApart(isEphemeral: (projectName: string) => boolean): void {
    this.isEphemeral = isEphemeral;
  }

  /** For a feature that keeps others from starting anything while it is at work on the same thing. */
  refuseWith(guard: ActionGuard): void {
    this.guards.push(guard);
  }

  /**
   * For what has to hold when the work begins, and not only when it was asked for: things change while it waits
   * its turn. One that is refused then fails, and says why.
   */
  refuseStartWith(guard: ActionGuard): void {
    this.startGuards.push(guard);
  }

  /** A failure to work out what to hide is worth a log line, but never worth stopping the work. */
  private redactorFor(row: ActionRow): Redactor {
    try {
      return this.redaction?.(row) ?? new Redactor();
    } catch (error) {
      this.logger.warn({ err: error, actionId: row.id }, "Could not work out what an action has to hide");
      return new Redactor();
    }
  }

  /**
   * Call once at boot, before anything is enqueued. Whatever was in flight when the last
   * process died can never finish, because its closure died with it. A deployment caught running
   * has no recorded end: Docker may have finished it, so it is uncertain rather than failed. What
   * runs on a node goes on there whatever happens to this process, and that node says how it ends.
   */
  recover(): number {
    const stranded = this.db
      .select()
      .from(actions)
      .where(and(inArray(actions.status, ["running", "queued"]), isNull(actions.node)))
      .all()
      .filter((row) => !this.interruptedClaims.some((claim) => claim(row)));

    for (const row of stranded) {
      const uncertain = row.status === "running" && isDeploymentAction(row.type);
      const reason = uncertain
        ? RESTARTED_DURING_DEPLOYMENT
        : this.withExplanation(
            row.status === "running" ? RESTARTED_WHILE_RUNNING : RESTARTED_WHILE_QUEUED,
            row.id,
          );
      this.interrupted.push(
        this.db
          .update(actions)
          .set({
            status: uncertain ? "uncertain" : "failed",
            error: reason,
            finishedAt: new Date(this.now()),
          })
          .where(eq(actions.id, row.id))
          .returning()
          .get(),
      );
      if (row.hasLog) {
        this.appendToClosedLog(
          row.id,
          stamp(this.now(), `${uncertain ? "Outcome unknown" : "Failed"}: ${reason}`),
        );
      }
    }
    if (stranded.length > 0) {
      this.logger.warn({ count: stranded.length }, "Concluded the actions interrupted by the last restart");
    }
    return stranded.length;
  }

  /**
   * Leaves a row out of {@link recover}, for work that a feature concludes itself after a restart.
   * Whoever claims a row must conclude it: nothing else ever will.
   */
  claimInterrupted(claim: (row: ActionRow) => boolean): void {
    this.interruptedClaims.push(claim);
  }

  /** Prunes once now and then hourly until `stop`. Call once at boot, after `recover`. */
  async startRetention(): Promise<void> {
    await this.pruneSafely();
    this.retentionTimer = setInterval(() => void this.pruneSafely(), RETENTION_INTERVAL_MS);
    this.retentionTimer.unref();
  }

  /**
   * Deletes the rows and log files of everything older than the newest {@link RETAINED_ACTIONS}.
   * Queued and running actions count towards that number but are never removed, however old. Each node
   * has that many of its own, so that a busy one does not push out what the others did. So have, on each
   * server, the projects that have a date to go: what is tried in them can take hundreds in an hour.
   */
  async prune(): Promise<number> {
    const removed = this.db
      .selectDistinct({ node: actions.node, ephemeral: actions.ephemeral })
      .from(actions)
      .all()
      .flatMap(({ node, ephemeral }) => this.pruneRows(node, ephemeral));

    for (const row of removed) {
      if (row.hasLog && row.node === null) {
        await rm(this.logPath(row.id), { force: true }).catch((error: unknown) => {
          this.logger.warn({ err: error, actionId: row.id }, "Could not delete an action log");
        });
      }
    }
    if (removed.length > 0) {
      this.logger.info({ count: removed.length }, "Pruned old actions");
    }
    return removed.length;
  }

  private pruneRows(
    node: string | null,
    ephemeral: boolean,
  ): Array<Pick<ActionRow, "id" | "hasLog" | "node">> {
    const whose = and(
      node === null ? isNull(actions.node) : eq(actions.node, node),
      eq(actions.ephemeral, ephemeral),
    );
    const oldestKept = this.db
      .select({ seq: actions.seq })
      .from(actions)
      .where(whose)
      .orderBy(desc(actions.seq))
      .limit(1)
      .offset(RETAINED_ACTIONS - 1)
      .get();
    return oldestKept === undefined
      ? []
      : this.db
          .delete(actions)
          .where(
            and(whose, lt(actions.seq, oldestKept.seq), notInArray(actions.status, ["queued", "running"])),
          )
          .returning({ id: actions.id, hasLog: actions.hasLog, node: actions.node })
          .all();
  }

  /**
   * Copies an Action of a node into this panel's list, as it stands there. Its log stays on that node,
   * and only that node can stop it. An Action of this server, or of another node, is never written over.
   */
  mirror(node: string, copy: MirroredAction): void {
    const before = this.db.select().from(actions).where(eq(actions.id, copy.id)).get();
    if (before !== undefined && before.node !== node) {
      this.logger.warn({ actionId: copy.id, node }, "A node sent an action under the id of another server's");
      return;
    }
    const row = this.db
      .insert(actions)
      .values({ ...copy, node, ephemeral: this.isOfEphemeral(copy) })
      .onConflictDoUpdate({ target: actions.id, set: { ...copy, node } })
      .returning()
      .get();
    // Whoever follows this one listens to the node itself, which sends its log along.
    this.safePublish(actionsTopic, toActionEntry(row));
    if (FINAL_STATUSES.has(row.status) && !FINAL_STATUSES.has(before?.status ?? "")) {
      this.tell(this.elsewhereListeners, row);
    }
    if (before === undefined) {
      this.countMirrored(node);
    }
  }

  private countMirrored(node: string): void {
    const count = (this.mirrored.get(node) ?? 0) + 1;
    if (count >= MIRRORED_BEFORE_PRUNING) {
      this.pruneRows(node, false);
      this.pruneRows(node, true);
    }
    this.mirrored.set(node, count % MIRRORED_BEFORE_PRUNING);
  }

  /**
   * The same as {@link onFinished}, for what did not run here: what a node did, what could not start,
   * what the last restart cut short. Only for telling people, never for working on it.
   */
  onEndedElsewhere(listener: (row: ActionRow) => void): () => void {
    this.elsewhereListeners.add(listener);
    return () => this.elsewhereListeners.delete(listener);
  }

  /** Tells what the last restart cut short. Call once at boot, when those who tell people listen. */
  tellInterrupted(): void {
    for (const row of this.interrupted.splice(0)) {
      this.tell(this.elsewhereListeners, row);
    }
  }

  /** Calls `listener` with every Action of this server, each time something about it changes. */
  onAnnounced(listener: (row: ActionRow) => void): () => void {
    this.announceListeners.add(listener);
    return () => this.announceListeners.delete(listener);
  }

  private tell(listeners: ReadonlySet<(row: ActionRow) => void>, row: ActionRow): void {
    for (const listener of listeners) {
      try {
        listener(row);
      } catch (error) {
        this.logger.warn({ err: error, actionId: row.id }, "An action listener failed");
      }
    }
  }

  /** Calls `listener` once for each Action that reaches a final status. Failures are logged and ignored. */
  onFinished(listener: (row: ActionRow) => void): () => void {
    this.finishListeners.add(listener);
    return () => this.finishListeners.delete(listener);
  }

  /** For work that changes something before it asks for its Action: throws what {@link enqueue} would, now. */
  assertCanEnqueue(
    input: Pick<EnqueueInput, "type" | "projectName" | "serviceName" | "holds" | "lane">,
  ): void {
    this.assertOpen(input);
    this.assertAdmissible(this.servicesOf(this.queueKey(input), input), input);
  }

  private assertOpen(input: Pick<EnqueueInput, "type" | "projectName" | "serviceName" | "holds">): void {
    if (this.stopping) {
      throw serviceUnavailable("shutting_down", "The panel is shutting down.");
    }
    this.storage.assertWritable();
    const refusal = this.refusalOf(this.guards, this.guardedOf(input));
    if (refusal !== null) {
      throw refusal;
    }
  }

  private guardedOf({ type, projectName, serviceName, holds = [] }: Guarded & Pick<EnqueueInput, "holds">) {
    return [{ type, projectName, serviceName }, ...holds.map((held) => ({ ...held, type }))];
  }

  private refusalOf(guards: readonly ActionGuard[], guarded: readonly Guarded[]): Error | null {
    for (const one of guarded) {
      for (const guard of guards) {
        const refusal = guard(one);
        if (refusal !== null) {
          return refusal;
        }
      }
    }
    return null;
  }

  /**
   * On whose behalf the work begins: the first of those who asked for it that nothing holds back by now. What
   * somebody else asked for since is not lost with what the first one may no longer do.
   */
  private sourceAtStart({ guarded, sources }: Job): ActionSource {
    const refusals = sources.map((source) => runAs(source, () => this.refusalOf(this.startGuards, guarded)));
    const source = sources.find((_, index) => refusals[index] === null);
    if (source === undefined) {
      throw refusals[0];
    }
    return source;
  }

  /** Stores the action and returns its row at once. The work starts on a later tick. */
  enqueue(input: EnqueueInput): ActionRow {
    this.assertOpen(input);
    const key = this.queueKey(input);
    const joined = this.joinWaiting(key, input);
    if (joined !== null) {
      return joined;
    }
    const services = this.servicesOf(key, input);
    this.assertAdmissible(services, input);
    const row = this.insert(input, "queued", null);

    let resolveDone: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    this.queue.push({
      id: row.id,
      type: input.type,
      title: input.title,
      key,
      services,
      guarded: this.guardedOf(input),
      yields: this.yieldsOf(input),
      run: input.run,
      join: input.join,
      joined: 0,
      sources: [this.sourceOf(input)],
      handedOver: false,
      committed: false,
      controller: new AbortController(),
      log: null,
      done,
      resolveDone,
    });

    this.announce(row);
    if (PANEL_ACTION_TYPES.has(input.type)) {
      this.makeWay();
    }
    queueMicrotask(() => this.pump());
    return row;
  }

  private yieldsOf({ yields }: EnqueueInput): boolean {
    return yields ?? currentSource()?.sandbox === true;
  }

  /** What is past its point of no return is left to end, which it is about to. */
  private makeWay(): void {
    for (const { yields, committed, controller, log } of this.running.values()) {
      if (yields && !committed && !controller.signal.aborted) {
        log?.write(stamp(this.now(), "Stopped for the panel to restart into another version"));
        controller.abort(new GaveWay());
      }
    }
  }

  /**
   * Adds a finished entry to the activity log for something that was instantaneous, such as a
   * sign-in. It has no output and never occupies a queue.
   */
  record(input: RecordInput): ActionRow {
    const status = input.status ?? "succeeded";
    const row = this.insert(input, status, input.error ?? null);
    this.announce(row);
    if (status === "failed") {
      // Nothing ran, so there is nothing to work on. Somebody has to hear of it all the same.
      this.tell(this.elsewhereListeners, row);
    }
    return row;
  }

  /**
   * Finishes an entry made with {@link record}, for something long-lived that must never hold a
   * service's queue, such as a console session. Until then the entry stays as it was recorded.
   */
  conclude(
    id: string,
    outcome: { status: "succeeded" | "failed" | "cancelled" | "uncertain"; error?: string },
  ): ActionRow {
    return this.finish(id, outcome.status, outcome.error ?? null);
  }

  /**
   * Puts back an Action that this database has never heard of, when it was restored from a copy saved
   * before that Action began. It goes on under its own id, with the log it has on disk, until
   * {@link conclude}. Does nothing for one that is there.
   */
  reinstate(id: string, input: Omit<RecordInput, "status" | "error">, startedAt: Date): void {
    if (this.db.select({ id: actions.id }).from(actions).where(eq(actions.id, id)).get() === undefined) {
      this.announce(
        this.insert(input, "running", null, { id, startedAt, hasLog: existsSync(this.logPath(id)) }),
      );
    }
  }

  /** Corrects what an entry made with {@link record} says it is, once that is known for certain. */
  retitle(id: string, title: string): void {
    this.announce(this.db.update(actions).set({ title }).where(eq(actions.id, id)).returning().get());
  }

  /** Adds a line to the log of an Action that is no longer being written by this process. */
  note(id: string, line: string): void {
    this.appendToClosedLog(id, stamp(this.now(), line));
  }

  /**
   * A queued action is cancelled on the spot. A running one is asked to stop through its
   * signal and stays `running` until `run` settles, so a service never has two actions at once.
   */
  cancel(id: string): ActionRow {
    const row = this.db.select().from(actions).where(eq(actions.id, id)).get();
    if (row === undefined) {
      throw notFound("This action does not exist.");
    }

    const queueIndex = this.queue.findIndex((job) => job.id === id);
    if (queueIndex !== -1) {
      const [job] = this.queue.splice(queueIndex, 1);
      job?.resolveDone();
      return this.finish(id, "cancelled", null);
    }

    const job = this.running.get(id);
    if (job === undefined) {
      throw conflict("action_finished", "This action has already finished.");
    }
    if (job.committed) {
      throw conflict("action_past_cancelling", "It is too late to cancel this: what it does is done.");
    }
    if (!job.controller.signal.aborted) {
      job.log?.write(stamp(this.now(), "Cancellation requested"));
      job.controller.abort(new DOMException("The action was cancelled.", "AbortError"));
    }
    return row;
  }

  async readLog(row: ActionRow): Promise<ActionLogView> {
    const flushed = this.running.get(row.id)?.log?.flushed();
    let tail: Awaited<ReturnType<typeof readLogTail>>;
    try {
      tail = await readLogTail(this.logPath(row.id), this.maxReadBytes, flushed?.bytes);
    } catch (error) {
      this.logger.error({ err: error, actionId: row.id }, "Action log could not be read");
      tail = { text: "", clipped: false };
    }
    return {
      // What a log was written with is not what it is read with: since then, a value may have become known.
      log: redactLines(this.redactorFor(row), tail.text),
      logTruncated: row.logTruncated || tail.clipped,
      logSeq: flushed?.seq ?? 0,
    };
  }

  /**
   * Graceful shutdown: drops what is queued, signals what is running and waits for it, up to
   * `timeoutMs`. Anything still running afterwards is picked up by `recover` at the next boot.
   */
  async stop(timeoutMs = 10_000): Promise<void> {
    this.stopping = true;
    clearInterval(this.retentionTimer);
    for (const job of this.queue.splice(0)) {
      this.finish(job.id, "failed", this.withExplanation(SHUT_DOWN_QUEUED, job.id));
      job.resolveDone();
    }

    const running = [...this.running.values()];
    for (const job of running) {
      job.controller.abort(new ShuttingDown());
    }

    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(running.map((job) => job.done)),
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    for (const { id, type } of this.running.values()) {
      this.logger.warn({ actionId: id, type }, "An action did not end in time: going on without it");
    }
    // A last chance. Anything left is read as uncertain at the next boot.
    this.recordHeldOutcomes();
  }

  /**
   * A row as it should be read. While its outcome is only held in memory the row still says it is
   * running, which is no longer true, and the outcome is not safe yet: that is what uncertain means.
   */
  current<Row extends Pick<ActionRow, "id" | "status">>(row: Row): Row {
    const held = this.heldOutcomes.get(row.id);
    return held === undefined
      ? row
      : { ...row, status: "uncertain", error: describeHeldOutcome(held), finishedAt: held.finishedAt };
  }

  /** True once {@link stop} has been called: what is running is being asked to stop because the panel is. */
  isStopping(): boolean {
    return this.stopping;
  }

  /** True when nothing is queued or running in this process. */
  isIdle(): boolean {
    return this.queue.length === 0 && this.running.size === 0;
  }

  /** Housekeeping: a failure is worth a log line, but never worth stopping the panel. */
  private async pruneSafely(): Promise<void> {
    try {
      await this.prune();
    } catch (error) {
      this.logger.error({ err: error }, "Could not prune old actions");
    }
  }

  /** Everything on this service, or anywhere without one, that has not finished. */
  private active(service?: string): Job[] {
    const jobs = [...this.running.values(), ...this.queue];
    return service === undefined ? jobs : jobs.filter((job) => job.services.includes(service));
  }

  /**
   * The services that something waits for or is at work on, as `project/service`: each under its own name, be it
   * on behalf of another one, where a row only says which service it was asked for.
   */
  engaged(): Set<string> {
    return new Set(this.active().flatMap(({ services }) => services));
  }

  /**
   * The title of what has this service to itself right now for the sake of another one, as a checked deployment
   * has the databases it may put back. Null when nothing does but `asking`, or only what was asked for it.
   */
  heldBy({ projectName, serviceName }: HeldService, asking: string): string | null {
    const service = `${projectName}/${serviceName}`;
    for (const { id, key, title, services } of this.running.values()) {
      if (id !== asking && key !== service && services.includes(service)) {
        return title;
      }
    }
    return null;
  }

  /** The services that a waiting or running Action needs, whichever it was asked for. None once it has ended. */
  neededBy(id: string): HeldService[] {
    const job = this.active().find((candidate) => candidate.id === id);
    return (job?.guarded ?? []).flatMap(({ projectName, serviceName }) =>
      projectName === undefined || serviceName === undefined ? [] : [{ projectName, serviceName }],
    );
  }

  /** Waiting work of the same kind already covers this request. Oldest first, so FIFO holds. */
  private joinWaiting(key: string | null, input: EnqueueInput): ActionRow | null {
    if (input.join === undefined || key === null) {
      return null;
    }
    const job = this.queue.find(
      (candidate) => candidate.key === key && candidate.type === input.type && candidate.join !== undefined,
    );
    if (job === undefined) {
      return null;
    }
    job.run = input.join(job.run);
    job.joined += 1;
    // It does the work of both from now on, and only gives way when neither would mind.
    job.yields &&= this.yieldsOf(input);
    job.sources.push(this.sourceOf(input));
    return this.db.select().from(actions).where(eq(actions.id, job.id)).get() ?? null;
  }

  /** Checked in the same tick as the insert: there is nothing to race with. */
  private assertAdmissible(services: readonly string[], input: Pick<EnqueueInput, "type">): void {
    if (this.handedOver !== null) {
      throw conflict("panel_restarting", "The panel is restarting. Try again once it is back.");
    }
    let refused = panelRefusal(input.type, this.active());
    for (const service of services) {
      refused ??= serviceRefusal(input.type, service, this.active(service));
    }
    if (refused !== null) {
      throw refused;
    }
  }

  private servicesOf(key: string | null, input: Pick<EnqueueInput, "holds">): readonly string[] {
    const held = (input.holds ?? []).flatMap((service) => this.queueKey(service) ?? []);
    return [...new Set([...(key === null ? [] : [key]), ...held])];
  }

  private queueKey(input: Pick<EnqueueInput, "projectName" | "serviceName" | "lane">): string | null {
    if (input.projectName !== undefined) {
      resourceName.parse(input.projectName);
    }
    if (input.lane !== undefined) {
      // No project has a colon in its name, so a lane is never taken for a service.
      return `lane:${input.lane}`;
    }
    if (input.serviceName === undefined) {
      return null;
    }
    resourceName.parse(input.serviceName);
    if (input.projectName === undefined) {
      throw new TypeError("An action with a service must also name its project.");
    }
    return `${input.projectName}/${input.serviceName}`;
  }

  /**
   * Who is asking, as the middleware saw it. Outside a request nothing is ambient: a socket session
   * names its person itself, and anything else is the panel's own work.
   */
  private sourceOf(input: Pick<EnqueueInput, "actorEmail">): ActionSource {
    const asked = currentSource();
    return {
      origin: asked?.origin ?? (input.actorEmail === undefined ? "system" : "session"),
      actorEmail: input.actorEmail ?? asked?.actorEmail,
      detail: asked?.detail,
      ...(asked?.commandLine === true ? { commandLine: true } : {}),
      ...(asked?.onBehalfOf === undefined ? {} : { onBehalfOf: asked.onBehalfOf }),
    };
  }

  private insert(
    input: Omit<EnqueueInput, "run" | "join" | "holds">,
    status: ActionStatus,
    error: string | null,
    known: Partial<Pick<ActionRow, "id" | "startedAt" | "hasLog">> = {},
  ): ActionRow {
    if (input.type === "" || input.title === "") {
      throw new TypeError("An action needs a type and a title.");
    }
    const now = new Date(this.now());
    const finished = status !== "queued" && status !== "running";
    const source = this.sourceOf(input);
    return this.db
      .insert(actions)
      .values({
        id: nanoid(),
        type: input.type,
        title: input.title,
        status,
        projectName: input.projectName ?? null,
        serviceName: input.serviceName ?? null,
        ephemeral: this.isOfEphemeral(input),
        actorEmail: source.actorEmail ?? null,
        origin: source.origin,
        originDetail: source.detail ?? null,
        error,
        createdAt: now,
        startedAt: finished ? now : null,
        finishedAt: finished ? now : null,
        ...known,
      })
      .returning()
      .get();
  }

  private isOfEphemeral({ projectName }: { projectName?: string | null }): boolean {
    return typeof projectName === "string" && this.isEphemeral(projectName);
  }

  private pump(): void {
    if (this.stopping) {
      return;
    }
    let index = 0;
    // Nobody overtakes on a service that an earlier job waits for. One that needs several of them would
    // otherwise wait for good behind a steady flow of work on each.
    const awaited = new Set<string>();
    // A job waits for as long as the panel could not record what it does.
    while (index < this.queue.length && !this.storage.isFailing()) {
      const job = this.queue[index];
      if (job === undefined || !this.canStart(job, awaited)) {
        for (const service of job?.services ?? []) {
          awaited.add(service);
        }
        index += 1;
        continue;
      }
      const row = this.markRunning(job);
      if (row !== null) {
        this.queue.splice(index, 1);
        this.start(job, row);
      }
    }
  }

  /** Null if that could not be written, in which case nothing has happened and the job stays queued. */
  private markRunning(job: Job): ActionRow | null {
    try {
      return this.db
        .update(actions)
        .set({ status: "running", startedAt: new Date(this.now()), hasLog: true })
        .where(eq(actions.id, job.id))
        .returning()
        .get();
    } catch (error) {
      if (!this.storage.report(error)) {
        // Waiting cannot fix this, so the job is given up on rather than left stuck in the queue.
        this.logger.error({ err: error, actionId: job.id }, "Action bookkeeping failed");
        this.queue.splice(this.queue.indexOf(job), 1);
        job.resolveDone();
        this.finish(job.id, "failed", describeError(error, new Redactor()));
      }
      return null;
    }
  }

  private canStart(job: Job, awaited: ReadonlySet<string>): boolean {
    if (PANEL_ACTION_TYPES.has(job.type)) {
      // All that can be running beside it is what gives way, and that takes a moment to stop.
      return this.running.size === 0;
    }
    if (job.yields && this.active().some(({ type }) => PANEL_ACTION_TYPES.has(type))) {
      return false;
    }
    return (
      (job.key !== null || this.globalRunning < this.maxGlobalConcurrency) &&
      job.services.every((service) => !this.busyServices.has(service) && !awaited.has(service))
    );
  }

  private occupy(job: Job): void {
    if (job.key === null) {
      this.globalRunning += 1;
    }
    for (const service of job.services) {
      this.busyServices.add(service);
    }
    this.running.set(job.id, job);
  }

  private release(job: Job): void {
    this.running.delete(job.id);
    if (job.key === null) {
      this.globalRunning -= 1;
    }
    for (const service of job.services) {
      this.busyServices.delete(service);
    }
    job.resolveDone();
  }

  private start(job: Job, row: ActionRow): void {
    this.occupy(job);
    void this.execute(job, row)
      .catch((error: unknown) => {
        this.logger.error({ err: error, actionId: job.id }, "Action bookkeeping failed");
      })
      .finally(() => {
        this.release(job);
        this.pump();
      });
  }

  private async execute(job: Job, row: ActionRow): Promise<void> {
    this.announce(row);

    const log = new ActionLogFile(
      this.logPath(job.id),
      this.maxLogBytes,
      (seq, line) => this.publishEvent(job.id, { kind: "log", seq, line }),
      this.logger,
    );
    job.log = log;
    const redactor = this.redactorFor(row);
    const lines = new LineRedactor(redactor, (line: string) => log.write(line));
    log.write(stamp(this.now(), `Started: ${row.title}`));
    if (this.simulated) {
      log.write(stamp(this.now(), SIMULATED));
    }
    if (job.joined > 0) {
      log.write(stamp(this.now(), `Also covers ${job.joined} later request${job.joined === 1 ? "" : "s"}`));
    }

    const ctx: ActionContext = {
      id: job.id,
      signal: job.controller.signal,
      log: (line) => {
        // A late callback from a finished run must not reopen or corrupt the record.
        if (this.running.has(job.id)) {
          for (const part of String(line)
            .replace(/\r?\n$/, "")
            .split("\n")) {
            lines.write(part.endsWith("\r") ? part.slice(0, -1) : part, undefined);
          }
        }
      },
      phase: (name) => {
        if (this.running.has(job.id)) {
          this.announce(
            this.db.update(actions).set({ phase: name }).where(eq(actions.id, job.id)).returning().get(),
          );
        }
      },
      handOver: () => {
        job.handedOver = true;
        this.handedOver = job;
      },
      commit: () => {
        job.committed = true;
      },
    };

    let failure: string | null = null;
    let stateLost = false;
    try {
      await runAs(this.sourceAtStart(job), () => job.run(ctx));
    } catch (error) {
      failure = describeError(error, redactor);
      stateLost = isDatabaseFailure(error);
      this.storage.report(error);
    }
    lines.flush();

    if (job.handedOver && failure === null) {
      log.write(
        stamp(this.now(), "Handed over: the panel restarts now, and its next start reports the outcome"),
      );
      await log.close();
      return;
    }
    if (job.handedOver) {
      this.handedOver = null;
    }

    // An aborted run counts as cancelled however it ended: returning early is what a
    // well-behaved run does, and it did not get to finish its work.
    let status: ActionStatus = failure === null ? "succeeded" : "failed";
    if (stateLost) {
      // Whatever this changed outside the panel happened, and the panel could not note it down.
      status = "uncertain";
      failure = `The panel could not save its state while this was running (${failure}). How far it got is not known, so check what it was working on.`;
    } else if (job.controller.signal.aborted && !(job.committed && failure === null)) {
      status = this.stopping ? "failed" : "cancelled";
      failure = this.stopping ? this.withExplanation(SHUT_DOWN, job.id) : null;
    }

    const outcome =
      status === "succeeded"
        ? "Succeeded"
        : status === "cancelled"
          ? "Cancelled"
          : status === "uncertain"
            ? `Outcome unknown: ${failure}`
            : `Failed: ${failure}`;
    log.write(stamp(this.now(), outcome));
    await log.close();

    this.finish(job.id, status, failure, log.isTruncated);
  }

  /**
   * Records how an Action ended. If the database refuses, the outcome is kept in memory and is written
   * as soon as storage is fixed: until then the Action reads as uncertain, and if the panel dies
   * first, `recover` finds it still running.
   */
  private finish(id: string, status: ActionStatus, error: string | null, logTruncated = false): ActionRow {
    const outcome: HeldOutcome = { status, error, finishedAt: new Date(this.now()), logTruncated };
    try {
      return this.recordOutcome(id, outcome);
    } catch (failure) {
      if (!this.storage.report(failure)) {
        throw failure;
      }
      this.logger.error({ err: failure, actionId: id }, "Could not record how an action ended");
      this.heldOutcomes.set(id, outcome);
      const row = this.current(this.db.select().from(actions).where(eq(actions.id, id)).get() as ActionRow);
      this.announce(row);
      return row;
    }
  }

  private recordOutcome(id: string, outcome: HeldOutcome): ActionRow {
    const row = this.db.update(actions).set(outcome).where(eq(actions.id, id)).returning().get();
    this.announce(row);
    this.tell(this.finishListeners, row);
    return row;
  }

  private recordHeldOutcomes(): void {
    for (const [id, outcome] of this.heldOutcomes) {
      try {
        this.recordOutcome(id, outcome);
      } catch (failure) {
        if (!this.storage.report(failure)) {
          this.logger.error({ err: failure, actionId: id }, "Could not record how an action ended");
        }
        return;
      }
      this.heldOutcomes.delete(id);
      this.appendToClosedLog(id, stamp(this.now(), "Storage is working again: this outcome is now recorded"));
    }
  }

  private announce(row: ActionRow): void {
    const entry = toActionEntry(row);
    this.publishEvent(row.id, { kind: "status", action: entry });
    this.safePublish(actionsTopic, entry);
    this.tell(this.announceListeners, row);
  }

  private publishEvent(id: string, event: ActionStreamEvent): void {
    this.safePublish(actionTopic(id), event);
  }

  private safePublish(topic: string, payload: unknown): void {
    try {
      this.publisher.publish(topic, payload);
    } catch (error) {
      this.logger.warn({ err: error, topic }, "Could not publish an action event");
    }
  }

  private appendToClosedLog(id: string, line: string): void {
    try {
      appendFileSync(this.logPath(id), `${line}\n`, { mode: 0o600 });
    } catch (error) {
      this.logger.warn({ err: error, actionId: id }, "Could not append to an action log");
    }
  }

  /** `id` is generated here and looked up in the database first: it never comes from a request. */
  private logPath(id: string): string {
    return join(this.actionsDir, `${id}.log`);
  }
}
