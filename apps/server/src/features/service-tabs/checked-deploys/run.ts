import { setTimeout as sleep } from "node:timers/promises";
import type {
  CheckedDeployReason,
  CheckedDeployRecord,
  CheckedDeployStatus,
  CheckedScript,
  ScriptRunStatus,
} from "@opsifier/contract";
import type { ActionContext } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { findAction, noteDeployment } from "../../actions/repo";
import { findReleaseRow } from "../../releases/repo";
import { pruneReleases } from "../../releases/service";
import { runDeploy } from "../../services/lifecycle";
import { inspectOwnedService } from "../../services/ownership";
import { saveServiceSpec } from "../../services/repo";
import { requireService, type ServiceTarget } from "../../services/service";
import { followingScripts, runWithinDeployment } from "../scripts/run";
import { sweepTestFiles } from "../site-tests/service";
import { comparePages, doubtful, namesOf, type SeenPage, wasThere, withSecondLook } from "./compare";
import { allCopiesOf, copiesOf, copyDatabases, dropCopies } from "./databases";
import { type CheckedSite, hostsOf, lookAt, sitesToCheck } from "./pages";
import { listCheckedDeploys, PANEL_STOPPED, pruneCheckedDeploys, updateCheckedDeploy } from "./repo";
import { isOfUse } from "./revertible";
import { describeError, undo } from "./undo";

/** Why a deployment does not stay. */
interface Stop {
  reason: CheckedDeployReason;
  detail: string | null;
}

const CANCELLED: Stop = { reason: "cancelled", detail: null };

/**
 * How long a version gets to answer once it runs, before its pages are looked at. Some take minutes to be
 * ready, and one that answers sooner is not waited for.
 */
const FIRST_ANSWER_MS = 180_000;
/** The same for a second look at a page, when the site had all that time already. */
const NEXT_ANSWER_MS = 45_000;
/** How many times in a row Docker is asked what runs, when it does not answer. */
const DOCKER_ATTEMPTS = 15;

/** Told apart from what a deployment itself can fail for: nothing was replaced yet. */
class CopyFailure extends Error {}

export interface CheckedCourse {
  /** The id of the checked deployment, which is that of the Action that made it. */
  id: string;
  target: ServiceTarget;
  /** What is known of it so far. It is written down again at each step, and never lost with the panel. */
  record: CheckedDeployRecord;
  fronts: readonly string[];
  /** The other services that work with its databases, which its Action has to itself too. */
  sharers: readonly string[];
  actorEmail: string | undefined;
  /** When it ended, for one that is undone later. */
  finishedAt: Date | null;
}

/** What only a deployment under way is told, past what is known of any. */
export interface AskedDeploy {
  force: boolean;
  /** Another tag of the image it is saved with, under its whole name. */
  image: { asked: string; saved: string } | null;
  /** The databases to copy, which its Action has to itself. */
  databases: readonly string[];
}

const plural = (count: number, one: string): string => `${count} ${one}${count === 1 ? "" : "s"}`;

function endOf(status: ScriptRunStatus, exitCode: number | null): string {
  if (status === "cancelled") {
    return "it was cancelled";
  }
  return exitCode === null ? `it ended as ${status}` : `it exited with code ${exitCode}`;
}

/** At most a few of them: the whole list is on the deployment's own page. */
function listed(names: readonly string[]): string {
  const shown = names.slice(0, 4).join(", ");
  return names.length > 4 ? `${shown} and ${names.length - 4} more` : shown;
}

/** The pages of one front are told apart from the service's own, which go by their path. */
const pagesAsSaid = (names: readonly string[], { serviceName }: ServiceTarget): string[] =>
  names.map((name) => (name.startsWith(`${serviceName} `) ? name.slice(serviceName.length + 1) : name));

/** What Docker or a script says is not always a sentence, and another one follows it. */
const closed = (text: string | null): string =>
  text === null || /[.!?]$/.test(text.trim()) ? (text ?? "").trim() : `${text.trim()}.`;

function sentenceOf({ reason, detail }: Stop, { views }: CheckedDeployRecord, target: ServiceTarget): string {
  switch (reason) {
    case "no-page-before":
      return `No page of its site could be seen before the deployment, to compare with. ${closed(detail)}`.trim();
    case "backup-failed":
      return `A database could not be copied. ${closed(detail)}`;
    case "deploy-failed":
      return closed(detail ?? "The deployment failed.");
    case "script-failed":
      return `A script that follows its deployments failed. ${closed(detail)}`;
    case "pages-unreadable":
      return `Its pages could not be opened again once the new version was in place. ${closed(detail)}`;
    case "worse": {
      const worse = pagesAsSaid(namesOf(views.filter((page) => page.worse.length > 0)), target);
      return `${worse.length} of ${plural(namesOf(views).length, "page")} got worse: ${listed(worse)}.`;
    }
    case "cancelled":
      return "It was cancelled.";
    case "asked":
      return "Somebody asked to undo it.";
  }
}

/** A deployment that proves itself, from its turn to its end, or the way back of one that was kept. */
export class CheckedDeployment {
  /** The way back goes to its end, whatever is asked meanwhile. */
  private readonly unhurried: ActionContext;
  private ended = false;

  constructor(
    private readonly deps: AppDeps,
    private readonly ctx: ActionContext,
    private readonly course: CheckedCourse,
  ) {
    this.unhurried = { ...ctx, signal: new AbortController().signal, phase: () => {} };
  }

  private save(change: Partial<CheckedDeployRecord> = {}): void {
    Object.assign(this.course.record, change);
    updateCheckedDeploy(this.deps.db, this.course.id, { record: this.course.record });
  }

  private end(status: CheckedDeployStatus, stop: Stop | null, detail = stop?.detail ?? null): void {
    this.ended = true;
    Object.assign(this.course.record, { reason: stop?.reason ?? null, detail });
    updateCheckedDeploy(this.deps.db, this.course.id, {
      status,
      record: this.course.record,
      finishedAt: this.course.finishedAt ?? new Date(this.deps.now()),
    });
  }

  /** Whatever becomes of this, its row says that it is over. Nobody would know what to do with it otherwise. */
  private async toItsEnd(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      if (!this.ended) {
        const reason = this.course.record.reason ?? "deploy-failed";
        this.end("stuck", { reason, detail: describeError(error) });
      }
      throw error;
    }
  }

  /**
   * As they are at each look: a version that was just deployed is told apart from the one before. Their
   * pages are those of the first look, whatever becomes of the settings meanwhile, and begin with one that
   * was there: a site is known to answer once that one does.
   */
  private get sites(): CheckedSite[] {
    const { target, fronts, record } = this.course;
    const sites = sitesToCheck(this.deps, target, fronts);
    if (record.views.length === 0) {
      return sites;
    }
    return sites.map((site) => {
      const own = record.views.filter(({ service }) => service === site.target.serviceName);
      const there = own.filter(({ before }) => wasThere(before));
      return {
        ...site,
        paths: [...new Set([...there, ...own].map(({ path }) => path))],
        neverThere: there.length === 0,
      };
    });
  }

  /** Which version of the service Docker holds, asked again for as long as it does not say. */
  private async versionInPlace(): Promise<number | undefined> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return (await inspectOwnedService(this.deps, this.course.target))?.version;
      } catch (error) {
        if (attempt === DOCKER_ATTEMPTS) {
          throw error;
        }
        await sleep(this.deps.rollout.pollMs);
      }
    }
  }

  /** Whether what ran before still runs. In doubt it does not: going back does no harm to it. */
  private async isUntouched(running: number | undefined): Promise<boolean> {
    if (!this.course.record.internal.replaced) {
      return true;
    }
    try {
      return (await this.versionInPlace()) === running;
    } catch (error) {
      this.ctx.log(`Docker does not say which version it runs: ${describeError(error)}`);
      return false;
    }
  }

  /** The whole of it. What it throws is how its Action ends, once its own row says so too. */
  deploy(asked: AskedDeploy): Promise<void> {
    return this.toItsEnd(() => this.prove(asked));
  }

  private async prove(asked: AskedDeploy): Promise<void> {
    const { deps, ctx } = this;
    const { target } = this.course;
    let running: number | undefined;
    let stop: Stop | null;
    try {
      running = await this.versionInPlace();
      stop =
        (await this.lookBefore()) ??
        (await this.replace(asked)) ??
        (await this.runScripts(ctx, "deploy")) ??
        (await this.judge());
    } catch (error) {
      stop = { reason: "deploy-failed", detail: describeError(error) };
    }
    const stopping = deps.actions.isStopping();
    if (ctx.signal.aborted && !stopping) {
      stop = CANCELLED;
    }
    // Right after the last look at the signal: from here on, it is kept or undone to the end.
    ctx.commit();
    if (stop === null) {
      await this.keep(asked);
      return;
    }
    if (await this.isUntouched(running)) {
      this.end("failed", stopping ? null : stop, stopping ? PANEL_STOPPED : stop.detail);
      await this.clearUp(this.dropOwnCopies, this.tidy);
      throw new Error(`${sentenceOf(stop, this.course.record, target)} Nothing was changed.`);
    }
    if (stopping) {
      // There is no time left to undo it. The next start says so, and offers the way back.
      this.end("interrupted", null, PANEL_STOPPED);
      throw new Error(`${PANEL_STOPPED} What runs now was not checked.`);
    }
    const facts = findAction(deps.db, ctx.id)?.deployment ?? null;
    try {
      await this.goBack(stop);
    } finally {
      if (facts !== null) {
        // The version put back noted itself on the same Action, which is about the one that did not stay.
        noteDeployment(deps.db, ctx.id, facts);
      }
    }
    throw new Error(this.outcome(stop));
  }

  /** The way back of one that was kept, or that nobody saw to its end. */
  async revert(): Promise<void> {
    const stop: Stop = { reason: "asked", detail: null };
    this.ctx.commit();
    await this.toItsEnd(() => this.goBack(stop));
    this.ctx.log(this.outcome(stop));
  }

  private outcome(stop: Stop): string {
    const { record, target } = this.course;
    const databases = record.databases.some(({ restored }) => restored);
    return [
      sentenceOf(stop, record, target),
      `Version ${record.previousRelease} runs again${databases ? ", with its databases as they were" : ""}.`,
      ...(record.stillWorse.length > 0
        ? [`Still not as before: ${listed(pagesAsSaid(record.stillWorse, target))}.`]
        : []),
    ].join(" ");
  }

  private async lookBefore(): Promise<Stop | null> {
    const { deps, ctx } = this;
    ctx.phase("check-before");
    ctx.log("Looking at the pages before anything changes");
    const { sites } = this;
    for (const front of this.course.fronts) {
      if (!sites.some((site) => site.target.serviceName === front)) {
        ctx.log(`${front} has no page to look at: it is gone, was never deployed, or has no domain`);
      }
    }
    try {
      const { pages, notes } = await lookAt(deps, ctx, sites, {
        settleMs: 0,
        keepAs: this.pictures("before"),
      });
      this.save({ views: this.compare(pages, []), notes });
      return pages.some(({ view }) => wasThere(view)) ? null : { reason: "no-page-before", detail: null };
    } catch (error) {
      return { reason: "no-page-before", detail: describeError(error) };
    }
  }

  private readonly pictures = (prefix: string) => ({ id: this.course.id, prefix });

  private readonly compare = (before: readonly SeenPage[], after: readonly SeenPage[]) =>
    comparePages(before, after, hostsOf(this.deps, this.course.target.projectName));

  private get before(): SeenPage[] {
    return this.course.record.views.map(({ service, path, device, before }) => ({
      service,
      path,
      device,
      view: before,
    }));
  }

  /** Puts the new version in place, its databases copied right before the switch. */
  private async replace({ force, image, databases }: AskedDeploy): Promise<Stop | null> {
    const { deps, ctx } = this;
    const { target, record } = this.course;
    try {
      await runDeploy(deps, target, ctx, {
        force,
        image: image?.asked,
        keepRelease: record.previousRelease ?? undefined,
        beforeReplacing: async () => {
          if (databases.length > 0) {
            ctx.phase("copy-databases");
            const quiet = { ...ctx, phase: () => {} };
            try {
              await copyDatabases(deps, quiet, target, requireService(deps, target), databases, (database) =>
                this.save({ databases: [...record.databases, database] }),
              );
            } catch (error) {
              throw new CopyFailure(describeError(error), { cause: error });
            }
          }
          // Written before Docker is told: past this, only looking at it says what runs.
          this.save({ internal: { ...record.internal, replaced: true } });
        },
      });
      return null;
    } catch (error) {
      return {
        reason: error instanceof CopyFailure ? "backup-failed" : "deploy-failed",
        detail: describeError(error),
      };
    } finally {
      const facts = findAction(deps.db, ctx.id)?.deployment;
      this.save({ image: facts?.image ?? null, release: facts?.release ?? null });
    }
  }

  /**
   * The scripts that follow a deployment, up to the first that fails: the next ones count on it. One that could
   * not run, because it already does elsewhere, says nothing against the version.
   */
  private async runScripts(ctx: ActionContext, during: CheckedScript["during"]): Promise<Stop | null> {
    const { deps } = this;
    const { target, record, actorEmail } = this.course;
    for (const script of followingScripts(deps, target)) {
      if (ctx.signal.aborted) {
        return CANCELLED;
      }
      ctx.phase("scripts");
      ctx.log(`Running ${script.name}, which follows each deployment`);
      const run = await runWithinDeployment(deps, ctx, target, script, actorEmail);
      const { id, status, exitCode, note } = run;
      this.save({ scripts: [...record.scripts, { name: script.name, runId: id, status, exitCode, during }] });
      if (status === "skipped") {
        ctx.log(`${script.name} was left out: ${note ?? "it could not run"}`);
      } else if (status !== "succeeded") {
        const why = note ?? endOf(status, exitCode);
        ctx.log(`${script.name} did not end well: ${why}`);
        return { reason: "script-failed", detail: `${script.name}: ${why}` };
      }
    }
    return null;
  }

  /** Opens the same pages again. Those that look worse get a second look, which decides. */
  private async judge(): Promise<Stop | null> {
    const { deps, ctx } = this;
    ctx.phase("check-after");
    ctx.log("Looking at the same pages again");
    const look = (sites: readonly CheckedSite[], prefix: string, settleMs: number) =>
      lookAt(deps, ctx, sites, { settleMs, keepAs: this.pictures(prefix) }).then(({ pages }) => pages);
    const { before } = this;
    let first: SeenPage[];
    try {
      first = await look(this.sites, "after", FIRST_ANSWER_MS).catch((error: unknown) => {
        ctx.signal.throwIfAborted();
        ctx.log(`${describeError(error)} Trying once more.`);
        return look(this.sites, "after", FIRST_ANSWER_MS);
      });
    } catch (error) {
      return { reason: "pages-unreadable", detail: describeError(error) };
    }
    let pages = this.compare(before, first);
    this.save({ views: pages });
    const unsure = doubtful(pages);
    if (unsure.length > 0) {
      ctx.log(`Looking once more at ${listed(pagesAsSaid(namesOf(unsure), this.course.target))}, to be sure`);
      const again = this.sites.flatMap((site) => {
        const paths = site.paths.filter((path) =>
          unsure.some((page) => page.service === site.target.serviceName && page.path === path),
        );
        return paths.length === 0 ? [] : [{ ...site, paths }];
      });
      try {
        pages = this.compare(before, withSecondLook(first, await look(again, "again", NEXT_ANSWER_MS)));
        this.save({ views: pages });
      } catch (error) {
        // The first look stands.
        ctx.log(describeError(error));
      }
    }
    for (const { service, path, device, worse } of pages) {
      if (worse.length > 0) {
        ctx.log(`${service} ${path} on a ${device === "phone" ? "phone" : "computer"}: ${worse.join(", ")}`);
      }
    }
    if (pages.some(({ worse }) => worse.length > 0)) {
      return { reason: "worse", detail: null };
    }
    const unseen = doubtful(pages);
    return unseen.length === 0
      ? null
      : {
          reason: "pages-unreadable",
          detail: `Never seen again: ${listed(pagesAsSaid(namesOf(unseen), this.course.target))}.`,
        };
  }

  private saveImage(image: string): void {
    const { deps } = this;
    const { projectName, serviceName } = this.course.target;
    const { spec } = requireService(deps, this.course.target);
    if (spec.source?.type === "image") {
      const source = { ...spec.source, image };
      saveServiceSpec(deps.db, projectName, serviceName, { ...spec, source }, new Date(deps.now()));
      this.ctx.log(`${image} is now the image it is saved with`);
    }
  }

  private async keep({ image }: AskedDeploy): Promise<void> {
    const { deps, ctx } = this;
    const { target, record } = this.course;
    const { spec } = requireService(deps, target);
    // Somebody may have saved another meanwhile, and that one was asked for later.
    if (image !== null && spec.source?.type === "image" && spec.source.image === image.saved) {
      this.saveImage(image.asked);
    }
    this.end("kept", null);
    const pages = namesOf(record.views).length;
    ctx.log(`Kept: ${plural(pages, "page")} looked at before and after, and none got worse`);
    await this.clearUp(
      this.dropEarlierCopies,
      () => pruneReleases(deps, requireService(deps, target), ctx.log),
      this.tidy,
    );
  }

  /** Says that it is on its way back, and why, before anything moves: the panel can stop at any time. */
  private setOut({ reason, detail }: Stop): void {
    Object.assign(this.course.record, { reason, detail });
    updateCheckedDeploy(this.deps.db, this.course.id, { status: "running", record: this.course.record });
  }

  private async goBack(stop: Stop): Promise<void> {
    const { deps, ctx, unhurried } = this;
    const { target, record, sharers, actorEmail } = this.course;
    ctx.phase("undo");
    ctx.log(`${sentenceOf(stop, record, target)} Going back to version ${record.previousRelease}`);
    const forget = this.forgettingItsTag();
    this.setOut(stop);
    const { back, obstacle } = await undo(deps, unhurried, {
      target,
      record,
      sharers,
      save: () => this.save(),
      actorEmail,
    });
    if (!back) {
      this.end("stuck", stop, obstacle);
      throw new Error(`${sentenceOf(stop, record, target)} It could not be undone. ${obstacle}`);
    }
    forget();
    try {
      // They clear what the other version left behind, such as a cache outside its databases.
      await this.runScripts(unhurried, "undo");
    } catch (error) {
      unhurried.log(`A script that follows its deployments could not run: ${describeError(error)}`);
    }
    await this.lookAfterwards();
    if (obstacle !== null) {
      this.end("stuck", stop, obstacle);
      throw new Error(`${this.outcome(stop)} ${obstacle}`);
    }
    this.end("reverted", stop);
    const held = record.stillWorse.length > 0;
    if (held && record.databases.some(({ backupId }) => backupId !== null)) {
      // Somebody has to find out why, and may need what the databases held then. They go with the next one's.
      ctx.log("Some pages are not what they were, so the copies of its databases stay among their backups");
    }
    await this.clearUp(...(held ? [] : [this.dropOwnCopies]), this.dropEarlierCopies, this.tidy);
  }

  /** The tag it was asked for goes with it, unless another image was saved since. Worked out while it is there. */
  private forgettingItsTag(): () => void {
    const { deps } = this;
    const { target, record } = this.course;
    const { id } = requireService(deps, target);
    const before =
      id === null || record.previousRelease === null
        ? undefined
        : findReleaseRow(deps.db, id, record.previousRelease);
    return () => {
      const { source } = requireService(deps, target).spec;
      if (
        record.tag !== null &&
        before !== undefined &&
        source?.type === "image" &&
        source.image === record.image
      ) {
        this.saveImage(before.image);
      }
    };
  }

  /** Whether the pages are what they were, now that the version from before is back. Says it, and no more. */
  private async lookAfterwards(): Promise<void> {
    const { deps, unhurried } = this;
    const { before } = this;
    try {
      const { pages } = await lookAt(deps, unhurried, this.sites, { settleMs: FIRST_ANSWER_MS });
      this.save({ stillWorse: namesOf(this.compare(before, pages).filter(({ worse }) => worse.length > 0)) });
    } catch (error) {
      unhurried.log(`Its pages could not be opened again: ${describeError(error)}`);
    }
  }

  /** Gives back the room of what had its use. Its end is written by then, and stands whatever becomes of this. */
  private async clearUp(...steps: (() => Promise<unknown>)[]): Promise<void> {
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        this.ctx.log(`Something was left to clear: ${describeError(error)}`);
      }
    }
  }

  private readonly dropOwnCopies = (): Promise<void> =>
    dropCopies(this.deps, copiesOf(this.course.record.databases), this.ctx.log);

  /** What earlier ones kept, to go back or of what was written meanwhile, had its time: this one takes its place. */
  private readonly dropEarlierCopies = async (): Promise<void> => {
    const { deps, ctx } = this;
    for (const { id, record } of listCheckedDeploys(deps.db, this.course.target)) {
      if (id !== this.course.id) {
        await dropCopies(deps, allCopiesOf(record.databases), ctx.log);
      }
    }
  };

  private readonly tidy = async (): Promise<void> => {
    const { deps, ctx } = this;
    const { target } = this.course;
    const service = requireService(deps, target);
    for (const { record } of pruneCheckedDeploys(deps.db, target, (row) => isOfUse(deps, service, row))) {
      await dropCopies(deps, allCopiesOf(record.databases), ctx.log);
    }
    await sweepTestFiles(deps);
  };
}
