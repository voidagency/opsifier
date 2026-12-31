import { setTimeout as sleep } from "node:timers/promises";
import type {
  CheckedDeployReason,
  CheckedDeployRecord,
  CheckedDeployStatus,
  CheckedPage,
  CheckedScript,
  ScriptRunStatus,
} from "@opsifier/contract";
import type { ActionContext } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { findAction, noteDeployment } from "../../actions/repo";
import { findReleaseRow } from "../../releases/repo";
import { pruneReleases } from "../../releases/service";
import { answeringPorts, knownPorts } from "../../services/availability";
import { containersOf, tellLastWords } from "../../services/last-words";
import { runDeploy } from "../../services/lifecycle";
import { inspectOwnedService } from "../../services/ownership";
import { saveServiceSpec } from "../../services/repo";
import { requireService, type ServiceTarget } from "../../services/service";
import { followingScripts, runWithinDeployment } from "../scripts/run";
import { SETTLE_MS } from "../site-tests/pages";
import { sweepTestFiles } from "../site-tests/service";
import { siteOf } from "../site-tests/site";
import {
  comparePages,
  doubtful,
  errorsIn,
  namesOf,
  notReadyIn,
  type SeenPage,
  stillShown,
  wasThere,
  withSecondLook,
} from "./compare";
import { allCopiesOf, copiesOf, copyDatabases, dropCopies } from "./databases";
import { accessTo, type CheckedSite, hostsOf, leftOnceListening, lookAt, sitesToCheck } from "./pages";
import {
  listCheckedDeploys,
  PANEL_STOPPED,
  pruneCheckedDeploys,
  readCheckedSettings,
  updateCheckedDeploy,
} from "./repo";
import { isOfUse } from "./revertible";
import { failsItself, fallsAnyway, runningTasks, whyFallen } from "./standing";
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
/** More looks than that would leave a version no more time than it has. */
const MOST_MORE_LOOKS = FIRST_ANSWER_MS / SETTLE_MS;
/**
 * Both go by what a rollout waits for before it believes in a version, which is 6 seconds. The first is how long
 * one that is only seen through others gets before what they make of it decides, and the second how long one that
 * answers nowhere is watched, since nothing else says that it runs.
 */
const ROLLOUTS_TO_START = 8;
const ROLLOUTS_TO_STAND = 5;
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
  /** The image that tag has to lead to. Null when whatever it leads to will do. */
  digest: string | null;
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
  /** What stood between the sites and their visitors at the first look, by the service that has them. */
  private readonly access = new Map<string, string>();
  /** When a version was last put in place, and what ran then. */
  private placed = { at: 0, tasks: new Set<string>() };
  /** Tasks of it that end by themselves say nothing: those of the version before did too. */
  private isUnsteady = false;
  /** Why nobody knows what this version is worth, when it stays for lack of a verdict. */
  private unchecked: string | null = null;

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
      this.adopt(asked.image);
      if (this.unchecked !== null) {
        // It may be as good as the one before, so it stays, and whoever looks at it can still undo it.
        this.end("interrupted", null, this.unchecked);
        throw new Error(`${this.unchecked} What runs now was not checked.`);
      }
      await this.keep();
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
    // One that an earlier version of the panel made says nothing of it.
    const shown = record.stillShown ?? [];
    return [
      sentenceOf(stop, record, target),
      `Version ${record.previousRelease} runs again${databases ? ", with its databases as they were" : ""}.`,
      ...(record.stillWorse.length > 0
        ? [`Still not as before: ${listed(pagesAsSaid(record.stillWorse, target))}.`]
        : []),
      ...(shown.length > 0
        ? [
            `Still showing what the version that left showed: ${listed(pagesAsSaid(shown, target))}. Something outside the databases may be keeping it, such as a cache: clear it, and add a script that does after each deployment.`,
          ]
        : []),
    ].join(" ");
  }

  private async lookBefore(): Promise<Stop | null> {
    const { deps, ctx } = this;
    ctx.phase("check-before");
    ctx.log("Looking at the pages before anything changes");
    const { sites } = this;
    const { target, record } = this.course;
    for (const site of sites) {
      this.access.set(site.target.serviceName, accessTo(deps, site.target));
    }
    if (sites.length > 0 && !sites.some((site) => site.target.serviceName === target.serviceName)) {
      const names = sites.map((site) => site.target.serviceName).join(", ");
      ctx.log(`${target.serviceName} has no address of its own to open: the pages of ${names} decide`);
      this.save({ internal: { ...record.internal, ports: await answeringPorts(deps, target) } });
      this.isUnsteady = await fallsAnyway(deps, target);
    }
    // Those that were chosen too, when others stand in for them.
    const chosen = readCheckedSettings(deps.db, target).fronts;
    for (const front of new Set([...chosen, ...this.course.fronts])) {
      if (!sites.some((site) => site.target.serviceName === front)) {
        ctx.log(`${front} has no page to look at: it is gone, stopped, was never deployed, or has no domain`);
      }
    }
    try {
      const { pages, notes } = await lookAt(deps, ctx, sites, {
        settleMs: 0,
        keepAs: this.pictures("before"),
      });
      // One that only stands in for others may have been failing for reasons of its own, and go on in another way.
      const counts = ({ service, view }: SeenPage) =>
        wasThere(view) || service === target.serviceName || chosen.includes(service);
      const left = pages.filter((page) => !counts(page));
      if (left.length > 0) {
        ctx.log(`Leaving out what did not show before either: ${listed(namesOf(left))}`);
      }
      this.save({ views: this.compare(pages.filter(counts), []), notes });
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
  private async replace({ force, image, digest, databases }: AskedDeploy): Promise<Stop | null> {
    const { deps, ctx } = this;
    const { target, record } = this.course;
    try {
      await runDeploy(deps, target, ctx, {
        force,
        image: image?.asked,
        digest: digest ?? undefined,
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
      this.placed = { at: performance.now(), tasks: await runningTasks(deps, target) };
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

  /**
   * Gives a service that has no site of its own the time to answer, when it did before. The sites it is seen
   * through never stopped: what they show, or kept from before, says neither that it is ready nor that it is
   * gone. A version that listens elsewhere than the one before answers too, and its pages say whether whoever
   * asks it knows. Answers with what is left of that time, and null when it is over and nothing answers.
   */
  private async untilItAnswers(ctx: ActionContext): Promise<number | null> {
    const { deps } = this;
    const { target, record } = this.course;
    const { ports = [] } = record.internal;
    if (ports.length === 0) {
      return FIRST_ANSWER_MS;
    }
    const known = [...new Set([...ports, ...(await knownPorts(deps, target))])];
    const { leftMs, listens } = await leftOnceListening(deps, ctx, target, known, FIRST_ANSWER_MS);
    return listens === false ? null : leftMs;
  }

  /**
   * Those of these services whose addresses, redirects, password or maintenance page somebody changed since the
   * first look. What their pages show now comes from that as much as from the version.
   */
  private changedSince(services: Iterable<string>): Set<string> {
    const { projectName } = this.course.target;
    return new Set(
      [...services].filter((serviceName) => {
        const known = this.access.get(serviceName);
        return known !== undefined && known !== accessTo(this.deps, { projectName, serviceName });
      }),
    );
  }

  /**
   * Gives a service that is only seen through others the rest of its time to start, when their pages got worse:
   * what they make of one that is not ready is theirs to choose, an error of their own or an empty page. One that
   * answers with that very error itself needs no more of it. Says whether there was something to wait for.
   */
  private async gaveItTime(ctx: ActionContext, unsure: readonly CheckedPage[]): Promise<boolean> {
    const { deps, placed } = this;
    const { target } = this.course;
    const leftMs = placed.at + ROLLOUTS_TO_START * deps.rollout.stableMs - performance.now();
    if (leftMs <= 0 || siteOf(deps, target) !== null) {
      return false;
    }
    const hosts = hostsOf(deps, target.projectName);
    const errors = unsure.flatMap((page) => errorsIn(page, hosts));
    if (await failsItself(deps, target, errors)) {
      return false;
    }
    ctx.log(`${target.serviceName} may still be starting: it has ${Math.ceil(leftMs / 1000)} s more`);
    await sleep(leftMs, undefined, { signal: ctx.signal });
    return true;
  }

  /**
   * Opens the same pages again and says how each compares. Those in doubt get a second look, which decides,
   * unless a proxy still answers in the place of a program behind it: that one gets the rest of its time to
   * start, one look after the other, so that others have the browser in between.
   */
  private async lookAgain(
    ctx: ActionContext,
    leftMs: number,
    /** Told what is known after each look, whose pictures are then kept. */
    note?: (pages: CheckedPage[]) => void,
  ): Promise<CheckedPage[]> {
    const { deps, before } = this;
    const { target } = this.course;
    const hosts = hostsOf(deps, target.projectName);
    const until = performance.now() + leftMs;
    const look = async (
      sites: readonly CheckedSite[],
      prefix: string,
      settleMs: number,
      awaited?: ReadonlyMap<string, readonly string[]>,
    ) => {
      const keepAs = note === undefined ? undefined : this.pictures(prefix);
      return (await lookAt(deps, ctx, sites, { settleMs, keepAs, awaited })).pages;
    };
    // An empty look would be taken for one at a site that was there all along.
    const firstMs = Math.max(leftMs, 1);
    let seen = await look(this.sites, "after", firstMs).catch((error: unknown) => {
      ctx.signal.throwIfAborted();
      ctx.log(`${describeError(error)} Trying once more.`);
      return look(this.sites, "after", firstMs);
    });
    let pages = this.compare(before, seen);
    note?.(pages);
    for (let more = 1; ; more += 1) {
      const all = doubtful(pages);
      const changed = this.changedSince(new Set(all.map(({ service }) => service)));
      const unsure = all.filter(({ service }) => !changed.has(service));
      const awaited = new Map<string, string[]>();
      const again = this.sites.flatMap((site) => {
        const own = unsure.filter(({ service }) => service === site.target.serviceName);
        const paths = site.paths.filter((path) => own.some((page) => page.path === path));
        const notReady = [...new Set(own.flatMap((page) => notReadyIn(page, hosts)))];
        if (notReady.length > 0) {
          awaited.set(site.target.serviceName, notReady);
        }
        return paths.length === 0 ? [] : [{ ...site, paths }];
      });
      const mayStillStart = awaited.size > 0 && more <= MOST_MORE_LOOKS && performance.now() < until;
      if (unsure.length === 0 || (more > 1 && !mayStillStart && !(await this.gaveItTime(ctx, unsure)))) {
        return pages;
      }
      const names = listed(pagesAsSaid(namesOf(unsure), target));
      ctx.log(
        more > 1 && mayStillStart
          ? `Something behind ${names} is still not ready: looking again`
          : `Looking once more at ${names}, to be sure`,
      );
      try {
        const prefix = more === 1 ? "again" : `again-${more}`;
        seen = withSecondLook(seen, await look(again, prefix, SETTLE_MS, awaited));
      } catch (error) {
        // The last look stands.
        ctx.log(describeError(error));
        return pages;
      }
      pages = this.compare(before, seen);
      note?.(pages);
    }
  }

  /**
   * Whether what was put in place is still up. The pages of others may hold without it: they never ask a worker
   * for anything. One that answers nowhere has nothing else to show, so it is watched for a while.
   */
  private async staysUp(ctx: ActionContext): Promise<Stop | null> {
    const { deps, placed, isUnsteady } = this;
    const { target, record } = this.course;
    if (siteOf(deps, target) !== null || isUnsteady) {
      return null;
    }
    const answers = (record.internal.ports ?? []).length > 0;
    const until = answers ? 0 : placed.at + ROLLOUTS_TO_STAND * deps.rollout.stableMs;
    const leftMs = until - performance.now();
    if (leftMs > 0) {
      ctx.log(
        `Nothing but its container says whether ${target.serviceName} is up: watching it for ${Math.ceil(leftMs / 1000)} s`,
      );
    }
    for (;;) {
      const why = await whyFallen(deps, target, placed.tasks);
      if (why !== null) {
        return { reason: "deploy-failed", detail: `The new tasks did not stay up: ${closed(why)}` };
      }
      if (performance.now() >= until) {
        return null;
      }
      await sleep(deps.rollout.pollMs, undefined, { signal: ctx.signal });
    }
  }

  /** What is left to go by once somebody changed the settings of a site: the others, if anything is. */
  private withoutChanged(pages: CheckedPage[]): CheckedPage[] {
    const unsure = doubtful(pages);
    const changed = this.changedSince(new Set(unsure.map(({ service }) => service)));
    if (changed.size === 0) {
      return pages;
    }
    const names = [...changed].join(", ");
    this.ctx.log(`The settings of ${names} changed meanwhile: these pages say nothing of this version`);
    const left = pages.map((page) =>
      changed.has(page.service) && unsure.includes(page) ? { ...page, after: null, worse: [] } : page,
    );
    this.save({ views: left });
    if (!left.some(({ before, after }) => after !== null && wasThere(before))) {
      this.unchecked = `The settings of ${names} changed meanwhile, so the pages can't be compared.`;
    }
    return left.filter((page) => !changed.has(page.service) || page.after !== null);
  }

  /** Whether the new version stays, going by the same pages. */
  private async judge(): Promise<Stop | null> {
    const { ctx } = this;
    const { target, record } = this.course;
    ctx.phase("check-after");
    ctx.log("Looking at the same pages again");
    const leftMs = await this.untilItAnswers(ctx);
    if (leftMs === null) {
      const ports = (record.internal.ports ?? []).join(", ");
      const detail = `${target.serviceName} answered on port ${ports} before, and does not any more.`;
      return { reason: "deploy-failed", detail };
    }
    let pages: CheckedPage[];
    try {
      pages = this.withoutChanged(await this.lookAgain(ctx, leftMs, (views) => this.save({ views })));
    } catch (error) {
      return { reason: "pages-unreadable", detail: describeError(error) };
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
      ? this.staysUp(ctx)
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

  /** A version that stays is what the service is saved with from now on. */
  private adopt(image: AskedDeploy["image"]): void {
    const { source } = requireService(this.deps, this.course.target).spec;
    // Somebody may have saved another meanwhile, and that one was asked for later.
    if (image !== null && source?.type === "image" && source.image === image.saved) {
      this.saveImage(image.asked);
    }
  }

  private async keep(): Promise<void> {
    const { deps, ctx } = this;
    const { target, record } = this.course;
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

  /**
   * What this version printed goes with it. One that never started has told already, and a person who changed
   * their mind has nothing to find out.
   */
  private async tellLastWords({ reason }: Stop): Promise<void> {
    const { deps, placed, unhurried } = this;
    const { target } = this.course;
    if (reason === "cancelled") {
      return;
    }
    const its = reason === "asked" ? await runningTasks(deps, target) : placed.tasks;
    await tellLastWords(deps, target, unhurried, await containersOf(deps, target, ({ id }) => its.has(id)));
  }

  private async goBack(stop: Stop): Promise<void> {
    const { deps, ctx, unhurried } = this;
    const { target, record, sharers, actorEmail } = this.course;
    ctx.phase("undo");
    ctx.log(`${sentenceOf(stop, record, target)} Going back to version ${record.previousRelease}`);
    const forget = this.forgettingItsTag();
    this.setOut(stop);
    await this.tellLastWords(stop);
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
    this.placed = { at: performance.now(), tasks: new Set() };
    forget();
    try {
      // They clear what the other version left behind, such as a cache outside its databases.
      await this.runScripts(unhurried, "undo");
    } catch (error) {
      unhurried.log(`A script that follows its deployments could not run: ${describeError(error)}`);
    }
    const { asBefore, silence } = await this.isAsBefore();
    const why = obstacle ?? silence;
    if (why !== null) {
      this.end("stuck", stop, why);
      throw new Error(`${this.outcome(stop)} ${why}`);
    }
    this.end("reverted", stop);
    if (!asBefore && record.databases.some(({ backupId }) => backupId !== null)) {
      // Somebody has to find out why, and may need what the databases held then. They go with the next one's.
      ctx.log(
        "Not every page is known to be as before, so the copies of its databases stay among their backups",
      );
    }
    await this.clearUp(...(asBefore ? [this.dropOwnCopies] : []), this.dropEarlierCopies, this.tidy);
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

  /**
   * Whether the pages are what they were, now that the version from before is back. One that nobody could see
   * again is not known to be. Says which, and does no more. A service that answers nowhere any more needs a
   * person, whatever those pages show.
   */
  private async isAsBefore(): Promise<{ asBefore: boolean; silence: string | null }> {
    const { unhurried } = this;
    const { target, record } = this.course;
    let silence: string | null = null;
    let others = record.views.filter(({ before }) => wasThere(before));
    let kept: string[] = [];
    try {
      const leftMs = await this.untilItAnswers(unhurried);
      if (leftMs === null) {
        const ports = (record.internal.ports ?? []).join(", ");
        silence = `${target.serviceName} still does not answer on port ${ports}, as it did before.`;
      }
      const now = await this.lookAgain(unhurried, leftMs ?? 0);
      others = doubtful(now);
      const unsure = namesOf(others);
      kept = stillShown(record.views, now).filter((page) => !unsure.includes(page));
    } catch (error) {
      unhurried.log(`Its pages could not be opened again: ${describeError(error)}`);
    }
    this.save({ stillWorse: namesOf(others), stillShown: kept });
    return { asBefore: silence === null && others.length === 0, silence };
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
