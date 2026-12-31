import type { WatchSettings } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { pollDrupal } from "../dependency-watch/feeds";
import { maintainTracked, sources } from "../dependency-watch/service";
import { nodesWith } from "../nodes/gather";
import type { NodeRow } from "../nodes/repo";
import { listProjects } from "../projects/repo";
import { countServices } from "../services/repo";
import { memoryRefusal } from "./capacity";
import { announceEndedExceptions, announceMissedSurvey } from "./events";
import { awayBecause, exceptedThere, hearNodes, restingBecause, roomOn } from "./link";
import { isTimeToTell, tellNews } from "./news";
import {
  insertSurvey,
  latestRanSurveys,
  listNews,
  pruneWatch,
  readWatchedNodes,
  readWatchSettings,
  runningSurveys,
  surveysOfWindow,
  watchedFlags,
  watchSince,
} from "./repo";
import { enqueueSurvey, settleInterruptedSurveys } from "./survey";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** How often the scheduler looks: a survey takes minutes, and the window hours. */
const TICK_MS = 60_000;
/** After a restart, nothing starts until Docker's tasks have had time to come back. */
export const DEFAULT_BOOT_GRACE_MS = 2 * 60_000;
/** A project whose last survey is older than this is surveyed as soon as the panel is back. */
export const CATCH_UP_AFTER_MS = 24 * HOUR_MS;
/** Before a window ends, what can be looked at of a project that waits is, without the rest of it. */
const LAST_CHANCE_MS = HOUR_MS;

export interface Window {
  /** The UTC day it belongs to, `YYYY-MM-DD`. */
  day: string;
  start: number;
  end: number;
}

const startOfDay = (ms: number) => ms - (ms % DAY_MS);

export function windowOf(
  dayStart: number,
  settings: Pick<WatchSettings, "windowStart" | "windowEnd">,
): Window {
  return {
    day: new Date(dayStart).toISOString().slice(0, 10),
    start: dayStart + settings.windowStart * HOUR_MS,
    end: dayStart + settings.windowEnd * HOUR_MS,
  };
}

/** Today's window, wherever `now` stands in it. */
export const todaysWindow = (now: number, settings: WatchSettings): Window =>
  windowOf(startOfDay(now), settings);

/** The last window that has ended: today's once it is over, yesterday's until then. */
export function lastEndedWindow(now: number, settings: WatchSettings): Window {
  const today = todaysWindow(now, settings);
  return now >= today.end ? today : windowOf(startOfDay(now) - DAY_MS, settings);
}

/** The projects the watch surveys by itself: those an administrator did not leave out, ephemeral ones aside. */
export function watchedProjects(deps: Pick<AppDeps, "db">): { name: string; createdAt: Date }[] {
  const flags = watchedFlags(deps.db);
  return listProjects(deps.db)
    .filter((project) => project.expiresAt === null && flags.get(project.name) !== false)
    .map((project) => ({ name: project.name, createdAt: project.createdAt }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** When a project's next survey starts by itself, at the earliest, or null when none will. */
export function nextSurveyAt(
  now: number,
  settings: WatchSettings,
  lastStartedAt: number | null,
  watched: boolean,
): number | null {
  if (!settings.enabled || !watched) {
    return null;
  }
  const today = todaysWindow(now, settings);
  const doneToday = lastStartedAt !== null && lastStartedAt >= today.start;
  if (now < today.start) {
    return today.start;
  }
  if (now < today.end && !doneToday) {
    return now;
  }
  return windowOf(startOfDay(now) + DAY_MS, settings).start;
}

export interface SchedulerOptions {
  /** Delays everything after boot. Tests use 0. */
  bootGraceMs?: number;
  tickMs?: number;
}

interface Due {
  project: string;
  trigger: "schedule" | "catch_up";
  windowDay: string | null;
}

/** Whether a survey can't wait any longer for a server that is away or has no room: the window is about to end. */
const isLastChance = (now: number, { start, end }: Window): boolean =>
  now < end && now >= end - Math.min(LAST_CHANCE_MS, (end - start) / 2);

/** Why a project waits, and whether some of it could be looked at all the same. */
interface Holding {
  reason: string | null;
  partly: boolean;
}

/** Why each server of a panel can't look at anything now, each asked once however many projects it has. */
class Standings {
  private readonly nodes = new Map<string, Promise<string | null>>();
  private own: { refusal: string | null } | undefined;

  constructor(
    private readonly deps: AppDeps,
    private readonly signal: AbortSignal,
  ) {}

  private here(): string | null {
    this.own ??= { refusal: memoryRefusal(this.deps) };
    return this.own.refusal;
  }

  private there(node: NodeRow): Promise<string | null> {
    const known = this.nodes.get(node.id) ?? this.ask(node);
    this.nodes.set(node.id, known);
    return known;
  }

  private async ask(node: NodeRow): Promise<string | null> {
    const away = awayBecause(this.deps, node) ?? restingBecause(this.deps, node);
    if (away !== null) {
      return away;
    }
    try {
      return await roomOn(this.deps, node, this.signal);
    } catch {
      return `${node.name} did not answer.`;
    }
  }

  /**
   * One server that is full, or away, holds all of a project back while there is time: it may be back within
   * the night, and a project is surveyed once a night.
   */
  async holding(project: string): Promise<Holding> {
    const watched = readWatchedNodes(this.deps.db);
    const nodes = nodesWith(this.deps, project).filter(({ id }) => id in watched);
    // Its tracked branches are looked at from here, wherever its services run.
    const isHere =
      nodes.length === 0 ||
      countServices(this.deps.db, project) > 0 ||
      sources(this.deps, project).length > 0;
    const servers = [
      ...(isHere ? [this.here()] : []),
      ...(await Promise.all(nodes.map((n) => this.there(n)))),
    ];
    return {
      reason: servers.find((refusal) => refusal !== null) ?? null,
      partly: servers.some((refusal) => refusal === null),
    };
  }
}

/**
 * Starts surveys by themselves: in the window, one project after another, and at boot for any project
 * whose last survey is more than a day old. A project waits while a server it has services on is at its
 * memory limit or can't be asked, and lets the others go first. In the last hour of the window it goes without
 * what is there, which is announced as not surveyed. One the window ended on without a survey is recorded as
 * missed, and announced once. What the night had to say goes in one message, when the last survey
 * is over, with what the nodes tell of their services.
 * Nothing is kept in memory that a restart would need: what ran is in `security_surveys`.
 */
export class WatchScheduler {
  private timer: NodeJS.Timeout | undefined;
  private readonly controller = new AbortController();
  private checkingFeeds = false;
  private stopped = false;
  private ticking = false;
  private readonly bootedAt: number;
  private readonly readyAt: number;
  /** Projects to catch up, decided once at boot. */
  private catchUp: Set<string> | undefined;
  /** Why surveys wait now, for the overview. */
  heldBack: string | null = null;
  /** What held each project back, by the day of the window. The newest one only. */
  private heldBackOn: { day: string; reasons: Map<string, string> } = { day: "", reasons: new Map() };
  private prunedDay: string | undefined;

  constructor(
    private readonly deps: AppDeps,
    private readonly options: SchedulerOptions = {},
  ) {
    this.bootedAt = deps.now();
    this.readyAt = this.bootedAt + (options.bootGraceMs ?? DEFAULT_BOOT_GRACE_MS);
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), this.options.tickMs ?? TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    this.controller.abort();
    clearInterval(this.timer);
  }

  /** One pass. Safe to call at any time; tests call it themselves. */
  async tick(): Promise<void> {
    if (this.stopped || this.ticking) {
      return;
    }
    this.ticking = true;
    try {
      await this.pass();
    } catch (error) {
      this.deps.logger.warn({ err: error }, "The security watch could not look at what is due");
    } finally {
      this.ticking = false;
    }
  }

  private async pass(): Promise<void> {
    if (this.deps.now() < this.readyAt) {
      return;
    }
    await hearNodes(this.deps, this.controller.signal);
    if (this.stopped) {
      return;
    }
    const now = this.deps.now();
    const { db } = this.deps;
    const settings = readWatchSettings(db);
    watchSince(db, new Date(this.bootedAt));
    maintainTracked(this.deps, this.prunedDay !== new Date(now).toISOString().slice(0, 10));
    this.prune(now, settings);
    announceEndedExceptions(this.deps, new Date(now));
    settleInterruptedSurveys(this.deps);
    this.recordMissed(now, settings);
    const calm = await this.startDue(now, settings);
    const news = listNews(db);
    if (!this.stopped && isTimeToTell(this.deps, news, calm)) {
      const elsewhere = await exceptedThere(this.deps, news, this.controller.signal);
      if (!this.stopped) {
        tellNews(this.deps, { calm, elsewhere });
      }
    }
  }

  /** Starts the next survey when one is due. True when none runs and none waits for its turn. */
  private async startDue(now: number, settings: WatchSettings): Promise<boolean> {
    if (!settings.enabled) {
      this.heldBack = null;
      return true;
    }
    if (!this.checkingFeeds && this.deps.tools.kind !== "fake") {
      this.checkingFeeds = true;
      void pollDrupal(
        this.deps,
        new Set(watchedProjects(this.deps).map((p) => p.name)),
        this.controller.signal,
      )
        .catch(() => {
          if (!this.stopped) this.deps.logger.warn("Could not process Drupal advisories.");
        })
        .finally(() => {
          this.checkingFeeds = false;
        });
    }
    // One survey at a time, whoever started it.
    if (runningSurveys(this.deps.db).length > 0) {
      return false;
    }
    const standings = new Standings(this.deps, this.controller.signal);
    const window = todaysWindow(now, settings);
    let held: string | null = null;
    for (const due of this.allDue(now, settings)) {
      const { reason, partly } = await standings.holding(due.project);
      if (this.stopped) {
        return false;
      }
      if (reason === null || (partly && isLastChance(now, window))) {
        this.heldBack = null;
        enqueueSurvey(this.deps, due.project, due.trigger, {
          windowDay: due.windowDay,
          patient: reason === null,
        });
        this.catchUp?.delete(due.project);
        return false;
      }
      this.holdBack(window.day, due.project, reason);
      held ??= reason;
    }
    if (held !== null && this.heldBack !== held) {
      this.deps.logger.info(`Security surveys wait: ${held}`);
    }
    this.heldBack = held;
    // Their turn may still come tonight. Outside the window, nobody knows when it will.
    return held === null || now < window.start || now >= window.end;
  }

  private holdBack(day: string, project: string, reason: string): void {
    if (this.heldBackOn.day !== day) {
      this.heldBackOn = { day, reasons: new Map() };
    }
    this.heldBackOn.reasons.set(project, reason);
  }

  /** What is due now, in the order it is to be looked at. */
  private allDue(now: number, settings: WatchSettings): Due[] {
    const projects = watchedProjects(this.deps);
    const lastRan = latestRanSurveys(this.deps.db);
    if (this.catchUp === undefined) {
      // Only what was there at boot is caught up: a project never surveyed waits for its window.
      this.catchUp = new Set(
        projects
          .filter(({ name }) => {
            const last = lastRan.get(name);
            return last !== undefined && this.bootedAt - last.startedAt.getTime() > CATCH_UP_AFTER_MS;
          })
          .map(({ name }) => name),
      );
    }
    const oldestFirst = (a: { name: string }, b: { name: string }) =>
      (lastRan.get(a.name)?.startedAt.getTime() ?? 0) - (lastRan.get(b.name)?.startedAt.getTime() ?? 0);
    const due: Due[] = [];
    for (const { name } of projects.filter(({ name }) => this.catchUp?.has(name)).sort(oldestFirst)) {
      const last = lastRan.get(name);
      if (last !== undefined && now - last.startedAt.getTime() <= CATCH_UP_AFTER_MS) {
        // Surveyed since boot, by hand or in the window: nothing left to catch up.
        this.catchUp?.delete(name);
        continue;
      }
      due.push({ project: name, trigger: "catch_up", windowDay: null });
    }
    const window = todaysWindow(now, settings);
    if (now >= window.start && now < window.end) {
      const caughtUp = new Set(due.map(({ project }) => project));
      for (const { name } of [...projects].sort(oldestFirst)) {
        const last = lastRan.get(name);
        if (!caughtUp.has(name) && (last === undefined || last.startedAt.getTime() < window.start)) {
          due.push({ project: name, trigger: "schedule", windowDay: window.day });
        }
      }
    }
    return due;
  }

  /**
   * A project the last window ended on without a survey of it in that window missed its survey: it is
   * recorded, with what held it back, and announced once.
   */
  private recordMissed(now: number, settings: WatchSettings): void {
    if (!settings.enabled) {
      return;
    }
    const window = lastEndedWindow(now, settings);
    // A window that began before the watch ran on this panel was never its to miss.
    if (window.start < watchSince(this.deps.db, new Date(this.bootedAt))) {
      return;
    }
    const ofWindow = surveysOfWindow(this.deps.db, window.day);
    const lastRan = latestRanSurveys(this.deps.db);
    for (const project of watchedProjects(this.deps)) {
      if (project.createdAt.getTime() >= window.start) {
        continue;
      }
      if (ofWindow.some((row) => row.projectName === project.name)) {
        continue;
      }
      const last = lastRan.get(project.name);
      if (last !== undefined && last.startedAt.getTime() >= window.start) {
        continue;
      }
      // What held it back says more than a restart in the middle of the night, when there were both.
      const reason =
        (this.heldBackOn.day === window.day ? this.heldBackOn.reasons.get(project.name) : undefined) ??
        (this.bootedAt > window.start
          ? "The panel was not running for the whole window."
          : "The window ended before its turn came: the other surveys took all of it.");
      insertSurvey(this.deps.db, {
        id: `missed-${window.day}-${project.name}`,
        projectName: project.name,
        trigger: "schedule",
        status: "missed",
        actionId: null,
        reason,
        windowDay: window.day,
        counts: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
        targets: [],
        startedAt: new Date(window.end),
        finishedAt: new Date(window.end),
      });
      announceMissedSurvey(this.deps, project.name, window.day, reason);
    }
  }

  /** Once a day, what is older than the watch keeps goes. */
  private prune(now: number, settings: WatchSettings): void {
    const day = new Date(now).toISOString().slice(0, 10);
    if (this.prunedDay === day) {
      return;
    }
    this.prunedDay = day;
    pruneWatch(this.deps.db, new Date(now - settings.retentionDays * DAY_MS));
  }
}

const schedulers = new WeakMap<AppDeps, WatchScheduler>();

export function startWatchScheduler(deps: AppDeps, options?: SchedulerOptions): WatchScheduler {
  const scheduler = new WatchScheduler(deps, options);
  schedulers.set(deps, scheduler);
  scheduler.start();
  return scheduler;
}

export function stopWatchScheduler(deps: AppDeps): void {
  schedulers.get(deps)?.stop();
  schedulers.delete(deps);
}

export const watchSchedulerFor = (deps: AppDeps): WatchScheduler | undefined => schedulers.get(deps);
