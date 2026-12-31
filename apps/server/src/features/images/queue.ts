import {
  type ImageBuildWait,
  type ImageProblem,
  imageBuildActionType,
  imageBuilderActionType,
} from "@opsifier/contract";
import { type ActionContext, type ActionRow, gaveWay, PANEL_ACTION_TYPES } from "../../core/actions";
import { runAs } from "../../core/actions/source";
import type { AppDeps } from "../../core/context";
import { AppError, conflict } from "../../core/errors";
import { nodesOf } from "../nodes/manager";
import { isAway } from "../nodes/work";
import { emitEvent } from "../notifications/service";
import { buildRefusals } from "../pipeline/barrier";
import {
  builderFor,
  letGo,
  nodeOfBuilder,
  noteAway,
  noteBack,
  STEADY_MS,
  serverGone,
  serverOfBuilder,
} from "./builders";
import { isShared, lookAtTroubles, type Standing, standingTroubles } from "./causes";
import { failure, problemOf } from "./problems";
import {
  type BuilderRow,
  type BuildRow,
  countFailedAlike,
  findBuildById,
  findImageById,
  listBuilders,
  listOpenBuilds,
  type OpenBuild,
  updateBuild,
} from "./repo";
import { type Placement, runBuild } from "./run";

/**
 * How often a server is put to work for one build. What was cut short by a restart, by a lost link or by a
 * disk that filled up is done once more. Then somebody has to look.
 */
const MAX_ATTEMPTS = 2;
/** The server may be there again by the time somebody reads why the image was not built. */
const lostTwice = (server: string) =>
  failure("server_lost", `${server} was cut off twice while it was building this image.`, { server });
/**
 * How often a build goes back in line for what others need as well. Half an hour apart, which is what a
 * registry that gives no more is left alone for, these are six hours.
 */
const MAX_RETURNS = 12;
/** For what nothing tells of, such as a registry that answers again. */
const LOOK_EVERY_MS = 60_000;
/** What several builds at a time may bring about: each is done again by itself before it is blamed for it. */
const TOGETHER = new Set(["build_disk_shared", "build_memory_shared", "builder_stopped"]);
const HOUR_MS = 60 * 60_000;
/** From this many images that fail alike within an hour, one message speaks for them and for those to come. */
const ALIKE = 3;

/** Why what only a delivery pipeline waited for goes away once pipelines are off: its code, and the words for it. */
export const TURNED_OFF = [
  "automation_off",
  "Delivery pipelines were turned off here before its turn came.",
] as const;

const holds = ({ images }: Standing, imageId: string): boolean => images.some(({ id }) => id === imageId);

/**
 * The builds that wait, and when each has its turn. They are rows of the database and nothing else: a
 * restart forgets none, and an Action exists only from the moment a build begins.
 */
export class BuildQueue {
  private timer: NodeJS.Timeout | undefined;
  private started = false;
  private asked = false;
  private looking: Promise<void> | null = null;
  private ending = new AbortController();
  private readonly unsubscribe: Array<() => void> = [];

  constructor(private readonly deps: AppDeps) {}

  /** Once at boot, before anything begins: what the last process was at goes back in line. */
  recover(): void {
    for (const { build } of listOpenBuilds(this.deps.db)) {
      if (build.status !== "running") {
        continue;
      }
      const returns = build.returns + 1;
      const tooOften = returns > MAX_RETURNS;
      if (build.attempts < MAX_ATTEMPTS && !tooOften) {
        this.backInLine(build, { returns });
      } else {
        this.close(
          build,
          "failed",
          failure("interrupted", "The panel stopped more than once while it was building this image."),
          tooOften || undefined,
        );
      }
    }
  }

  start(): void {
    this.started = true;
    this.ending = new AbortController();
    this.timer = setInterval(() => void this.lookAgain(), LOOK_EVERY_MS);
    this.timer.unref();
    this.unsubscribe.push(
      nodesOf(this.deps).onConnected((id) => {
        noteBack(this.deps, id);
        this.kick();
        // One that was away is given nothing before that.
        setTimeout(() => this.kick(), STEADY_MS + 100).unref();
      }),
      nodesOf(this.deps).onRemoved((tx, node) => {
        letGo(tx, node);
        this.kick();
      }),
      this.deps.actions.onFinished((action) => this.settle(action)),
    );
    this.kick();
  }

  stop(): void {
    this.started = false;
    clearInterval(this.timer);
    this.ending.abort(new Error("The panel is shutting down."));
    for (const unsubscribe of this.unsubscribe.splice(0)) {
      unsubscribe();
    }
  }

  /** Whether what was in the way still is, and what can begin by now. One look at a time. */
  lookAgain(): Promise<void> {
    this.looking ??= lookAtTroubles(this.deps, this.ending.signal)
      .catch((error: unknown) => {
        if (!this.ending.signal.aborted) {
          this.deps.logger.error({ err: error }, "Could not look at what keeps images from being built");
        }
      })
      .finally(() => {
        this.looking = null;
        this.kick();
      });
    return this.looking;
  }

  /** Has the queue looked at once whoever asked is done: something may be able to begin. */
  kick(): void {
    if (!this.asked && this.started) {
      this.asked = true;
      queueMicrotask(() => {
        this.asked = false;
        this.look();
      });
    }
  }

  /** Why nothing can begin: the panel is about to restart into another version, or can't write any more. */
  private pausedBy(): ImageProblem | null {
    try {
      this.deps.actions.assertCanEnqueue({ type: imageBuildActionType });
      return null;
    } catch (error) {
      return problemOf(error);
    }
  }

  private look(): void {
    if (!this.started || this.pausedBy() !== null) {
      return;
    }
    try {
      const open = listOpenBuilds(this.deps.db);
      const waiting = open.filter(({ build }) => build.status === "waiting");
      if (waiting.length === 0) {
        return;
      }
      const builders = listBuilders(this.deps.db);
      const troubles = standingTroubles(this.deps);
      const running = open.map(({ build }) => build).filter(({ status }) => status === "running");
      /** Servers where nothing more begins until one that has to be alone there has had its turn. */
      const kept = new Set<string>();
      for (const each of waiting) {
        const { build, image } = each;
        const builder = troubles.some((trouble) => holds(trouble, image.id))
          ? null
          : builderFor(builders, image);
        if (builder === null || kept.has(builder.id)) {
          continue;
        }
        if (!this.fits(builder, build, running)) {
          if (build.alone) {
            kept.add(builder.id);
          }
          continue;
        }
        const begun = this.begin(each, { builder, node: nodeOfBuilder(this.deps, builder) });
        if (begun !== null) {
          running.push(begun);
        }
      }
    } catch (error) {
      this.deps.logger.error({ err: error }, "Could not look at the images waiting to be built");
    }
  }

  /** Whether a server can take a build beside those it is at. */
  private fits(builder: BuilderRow, build: BuildRow, running: readonly BuildRow[]): boolean {
    const there = running.filter(({ builderId }) => builderId === builder.id);
    return (
      there.length < (build.alone ? 1 : builder.atOnce) &&
      !there.some(({ alone }) => alone) &&
      // The same code twice, for two tags pushed together: the second has only its names to be given.
      !running.some(
        ({ imageId, commit, refKind }) =>
          imageId === build.imageId &&
          commit === build.commit &&
          (refKind === "tag") === (build.refKind === "tag"),
      )
    );
  }

  private begin({ build, image }: OpenBuild, placement: Placement): BuildRow | null {
    const { deps } = this;
    const begun = updateBuild(deps.db, build.id, {
      status: "running",
      builderId: placement.builder.id,
      server: serverOfBuilder(deps, placement.builder),
      startedAt: new Date(deps.now()),
    });
    try {
      const action = runAs(
        {
          origin: build.origin,
          ...(build.actorEmail === null ? {} : { actorEmail: build.actorEmail }),
          ...(build.originDetail === null ? {} : { detail: build.originDetail }),
        },
        () =>
          deps.actions.enqueue({
            type: imageBuildActionType,
            title: `Build ${image.projectName}/${image.name} from ${build.refName}`,
            projectName: image.projectName,
            lane: `image-build:${build.id}`,
            yields: true,
            run: (ctx) => this.perform(build.id, placement, ctx),
          }),
      );
      updateBuild(deps.db, build.id, { actionId: action.id });
      return begun ?? null;
    } catch (error) {
      // The panel is about to restart, or can't write down what it does: it is for later.
      updateBuild(deps.db, build.id, {
        status: "waiting",
        builderId: null,
        server: null,
        startedAt: null,
      });
      deps.logger.info({ err: error, buildId: build.id }, "An image can't be built yet");
      return null;
    }
  }

  private async perform(id: string, placement: Placement, ctx: ActionContext): Promise<void> {
    const before = findBuildById(this.deps.db, id)?.attempts ?? 0;
    try {
      await runBuild(this.deps, id, placement, ctx);
      this.end(id, "succeeded");
    } catch (error) {
      const back = await this.wayBack(id, before, placement, error, ctx);
      const build = findBuildById(this.deps.db, id);
      if (build === undefined || this.deps.actions.isStopping()) {
        // A row left running goes back in line at the next start.
        throw error;
      }
      if (gaveWay(ctx.signal)) {
        ctx.log("The build goes back to its place in line, and starts again by itself once the panel has");
        this.backInLine(build, { attempts: before });
      } else if (ctx.signal.aborted) {
        this.close(build, "cancelled");
      } else if (back === null) {
        const { node } = placement;
        this.close(build, "failed", node !== null && isAway(error) ? lostTwice(node.name) : error);
      } else if (back.returns <= MAX_RETURNS) {
        const place = back.queuedAt === undefined ? "to its place in line" : "in line behind the others";
        const when = back.alone === true ? "with nothing beside it" : "once this is over";
        ctx.log(`The build goes back ${place}, and starts again by itself ${when}`);
        this.backInLine(build, back);
      } else {
        const { code, message, params } = problemOf(error);
        const tries = `It went back in line ${build.returns} times, and is given up.`;
        ctx.log(tries);
        this.close(build, "failed", failure(code, `${message} ${tries}`, params), true);
      }
      throw error;
    } finally {
      this.kick();
    }
  }

  /**
   * What changes of a build that failed for something others need as well: it then waits for that, as they do,
   * behind them. Null when the failure is its own, or when it has kept its server busy often enough.
   */
  private async wayBack(
    id: string,
    before: number,
    placement: Placement,
    error: unknown,
    ctx: ActionContext,
  ): Promise<(Partial<BuildRow> & Pick<BuildRow, "returns">) | null> {
    const { deps } = this;
    const build = findBuildById(deps.db, id);
    const image = build === undefined ? undefined : findImageById(deps.db, build.imageId);
    if (build === undefined || image === undefined || ctx.signal.aborted) {
      return null;
    }
    const { code } = problemOf(error);
    const behind = { queuedAt: new Date(deps.now()), returns: build.returns + 1 };
    if (TOGETHER.has(code) && !build.alone) {
      return { ...behind, attempts: before, alone: true };
    }
    const { node } = placement;
    if (node !== null && (code === "server_stopping" || nodesOf(deps).find(node.id) === undefined)) {
      // Somebody had its server start again, or took it from the panel: the build had no part in that.
      noteAway(deps, node.id);
      return { attempts: before, returns: behind.returns };
    }
    if (isAway(error) && node !== null) {
      noteAway(deps, node.id);
    } else {
      try {
        if (!(await isShared(deps, image, placement, error, ctx.signal))) {
          return null;
        }
      } catch (cause) {
        if (!ctx.signal.aborted) {
          deps.logger.warn({ err: cause, buildId: id }, "Could not look at why an image was not built");
        }
        return null;
      }
    }
    if (code === "registry_limited" || code === "code_disk_low") {
      // It stopped as it read its base images, or as its code came: that server had not begun.
      return { ...behind, attempts: before };
    }
    // What is over already was a moment's trouble. Nothing says when to try again, so it counts for a try.
    const waits = standingTroubles(deps).some((trouble) => holds(trouble, image.id));
    const attempts = waits ? build.attempts : Math.max(build.attempts, before + 1);
    return attempts === before || build.digest !== null || attempts < MAX_ATTEMPTS
      ? { ...behind, attempts }
      : null;
  }

  private end(id: string, status: "succeeded"): void {
    const build = findBuildById(this.deps.db, id);
    if (build !== undefined) {
      this.close(build, status);
    }
  }

  /** An Action that ended without its work ever beginning, such as one cancelled while it was held back. */
  private settle(action: ActionRow): void {
    if (action.type === imageBuilderActionType) {
      this.kick();
    }
    if (PANEL_ACTION_TYPES.has(action.type)) {
      // It didn't come to a restart. This is told a moment before anything else can begin.
      setImmediate(() => this.kick());
    }
    if (action.type !== imageBuildActionType || this.deps.actions.isStopping()) {
      return;
    }
    const left = listOpenBuilds(this.deps.db).find(
      ({ build }) => build.actionId === action.id && build.status === "running",
    );
    if (left !== undefined) {
      if (action.status === "cancelled") {
        this.close(left.build, "cancelled");
      } else {
        this.close(left.build, "failed", failure("internal", action.error ?? "It did not start."));
      }
      this.kick();
    }
  }

  /** At the place it had, unless it is given another. What nobody but a pipeline wants may no longer be wanted. */
  private backInLine(build: BuildRow, changes: Partial<BuildRow> = {}): void {
    const { id } = build;
    const project = findImageById(this.deps.db, build.imageId)?.projectName;
    if (build.pipeline && project !== undefined && buildRefusals(this.deps, project).length > 0) {
      this.drop(build, ...TURNED_OFF);
      return;
    }
    updateBuild(this.deps.db, id, {
      status: "waiting",
      actionId: null,
      builderId: null,
      server: null,
      startedAt: null,
      ...changes,
    });
  }

  /**
   * Whoever started one by hand looks at how it ends. Nobody looks at the others, nor at one that was given up
   * hours later: such a failure has to be told.
   */
  private close(
    build: BuildRow,
    status: "succeeded" | "failed" | "cancelled",
    error?: unknown,
    told = ["push", "watch"].includes(build.trigger),
  ): void {
    const problem = error === undefined ? null : problemOf(error);
    updateBuild(this.deps.db, build.id, { status, problem, finishedAt: new Date(this.deps.now()) });
    // A version that a registry already has is where it should be, whoever put it there.
    if (told && status === "failed" && problem !== null && problem.code !== "version_exists") {
      this.tell(build, problem);
    }
  }

  private tell(build: BuildRow, { code, message }: ImageProblem): void {
    const { deps } = this;
    const image = findImageById(deps.db, build.imageId);
    if (image === undefined) {
      return;
    }
    const name = `${image.projectName}/${image.name}`;
    const alike = countFailedAlike(deps.db, code, new Date(deps.now() - HOUR_MS));
    emitEvent(
      deps,
      alike < ALIKE
        ? {
            id: `image-build:${build.id}`,
            name: "imageBuildFailed",
            title: `Image ${name} could not be built from ${build.refName}`,
            body: message,
          }
        : {
            // The same for all those of an hour, so that no channel hears of it twice.
            id: `image-builds:${code}:${Math.floor(deps.now() / HOUR_MS)}`,
            name: "imageBuildFailed",
            title: "Several images could not be built",
            body: `${alike} failed in the same way within an hour, and others may have since: the Images page has them all. The last was ${name}, from ${build.refName}.\n${message}`,
          },
    );
  }

  /** Why each build that waits does, and what goes before it. By the id of the build. */
  waits(troubles: readonly Standing[] = standingTroubles(this.deps)): Map<string, ImageBuildWait> {
    const builders = listBuilders(this.deps.db);
    const paused = this.pausedBy();
    const ahead = new Map<string, number>();
    const waits = new Map<string, ImageBuildWait>();
    for (const { build, image } of listOpenBuilds(this.deps.db)) {
      if (build.status !== "waiting") {
        continue;
      }
      const builder = builderFor(builders, image);
      if (builder === null) {
        waits.set(
          build.id,
          image.lostServer === null
            ? { reason: "no_server", problem: null, ahead: 0 }
            : { reason: "server_gone", problem: serverGone(image.lostServer), ahead: 0 },
        );
        continue;
      }
      const trouble = troubles.find((each) => holds(each, image.id));
      const before = ahead.get(builder.id) ?? 0;
      if (trouble === undefined) {
        // Those that are held back let the others by.
        ahead.set(builder.id, before + 1);
      }
      const problem = trouble?.problem ?? paused;
      waits.set(build.id, { reason: problem === null ? "turn" : "trouble", problem, ahead: before });
    }
    return waits;
  }

  /** What waits is cancelled on the spot. What runs is asked to stop, and says so once it has. */
  cancel(build: BuildRow): void {
    if (build.status === "waiting") {
      this.close(build, "cancelled");
      return;
    }
    if (build.status !== "running") {
      throw conflict("build_finished", "This build has already finished.");
    }
    if (build.actionId === null) {
      throw new AppError(409, "build_starting", "This build is just starting. Try again in a moment.");
    }
    this.deps.actions.cancel(build.actionId);
  }

  /** Gives up on one that waits, for a reason of the panel's own. */
  drop(build: BuildRow, code: string, message: string): void {
    updateBuild(this.deps.db, build.id, {
      status: "cancelled",
      problem: { code, message },
      finishedAt: new Date(this.deps.now()),
    });
  }
}

const queues = new WeakMap<AppDeps, BuildQueue>();

export function queueOf(deps: AppDeps): BuildQueue {
  const queue = queues.get(deps) ?? new BuildQueue(deps);
  queues.set(deps, queue);
  return queue;
}
