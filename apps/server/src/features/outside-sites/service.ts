import {
  describeOutsideFinding,
  MAX_OUTSIDE_SITES,
  OUTSIDE_WAIT_SECONDS,
  type OutsideExpectation,
  type OutsideLook,
  type OutsideReading,
  type OutsideReadingPage,
  type OutsideSite,
  type OutsideState,
  outsideExpectation,
  outsideExpectationKey,
  outsideVerdict,
  type saveOutsideSiteRequest,
} from "@opsifier/contract";
import { nanoid } from "nanoid";
import type { z } from "zod";
import type { ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { badRequest, conflict, notFound, tooManyRequests } from "../../core/errors";
import { findAction } from "../actions/repo";
import { nextRunFrom } from "../backups/service";
import { emitSummary } from "../notifications/service";
import { findProject } from "../projects/repo";
import { getPanelDomainSettings } from "../server/settings";
import { isBeingRestored } from "../server-backup/service";
import { type News, NOTHING_TOLD, newsOf, partsOf } from "./news";
import { network, type Reach } from "./reach";
import { type Pace, readSite } from "./read";
import {
  addReading,
  addSite,
  changeReading,
  changeSite,
  countSites,
  dropSite,
  findSite,
  findSiteNamed,
  forgetReadings,
  hasProgram,
  lastReading,
  lastReadings,
  listReadings,
  listSites,
  nextDueSite,
  type ReadingRow,
  type SiteRow,
} from "./repo";

const TICK_MS = 15_000;
/** After a restart, there is more pressing work than looking at what others run. */
const BOOT_GRACE_MS = 60_000;
/** How long a reading waits, and waits again, for the program on the server of the site to be done. */
const PUT_OFF_MS = 60_000;
/** How many readings somebody asked for go on at once. Those of the schedules follow each other. */
const LANES = 3;

interface Asked {
  trigger: OutsideReading["trigger"];
  askedBy: string | null;
}

interface Reader {
  /** Null for a schedule, which has no Action. */
  actionId: string | null;
}

interface Holder {
  actionId: string;
  /** Whether the program on its server changes nothing, as when it counts what the log says. */
  onlyLooks: boolean;
}

/** What one panel is doing about the sites it looks at. */
export class OutsideSites {
  /** Where it looks, and how fast. A test stands in for both. */
  reach: Reach = network;
  pace: Partial<Pace> = {};
  bootGraceMs = BOOT_GRACE_MS;

  private readonly reading = new Map<string, Reader>();
  private readonly held = new Map<string, Holder>();
  private readonly stopping = new AbortController();
  private readonly startedAt: number;
  private timer: NodeJS.Timeout | undefined;
  private working: Promise<void> | null = null;
  private turn = 0;

  constructor(private readonly deps: AppDeps) {
    this.startedAt = deps.now();
  }

  start(): void {
    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.stopping.abort(new Error("The panel is stopping."));
    await this.working;
  }

  /** Begins with what is due, unless it is at it already. */
  tick(): void {
    if (
      this.working !== null ||
      this.stopping.signal.aborted ||
      this.deps.now() < this.startedAt + this.bootGraceMs
    ) {
      return;
    }
    this.working = this.followSchedules()
      .catch((error: unknown) => {
        // A full disk, for one. What is due stays due, and the next turn tries again.
        this.deps.logger.error({ err: error }, "Could not follow the schedules of the sites elsewhere");
      })
      .finally(() => {
        this.working = null;
      });
  }

  /** Once whatever is under way is over. */
  async settled(): Promise<void> {
    await this.working;
  }

  /** What is reading a site from outside. */
  readerOf(siteId: string): Reader | null {
    return this.stillThere(this.reading, siteId);
  }

  /** What has the program on its server at work. */
  holderOf(siteId: string): Holder | null {
    return this.stillThere(this.held, siteId);
  }

  /** An Action that was cancelled before its turn came has nothing left to say that it is over. */
  private stillThere<T extends Reader>(ones: Map<string, T>, siteId: string): T | null {
    const one = ones.get(siteId);
    if (one === undefined) {
      return null;
    }
    if (one.actionId !== null) {
      const action = findAction(this.deps.db, one.actionId);
      if (action === undefined || !["queued", "running"].includes(this.deps.actions.current(action).status)) {
        ones.delete(siteId);
        return null;
      }
    }
    return one;
  }

  /**
   * Keeps a site to one Action for as long as the program on its server is at work. Nobody changes it meanwhile, since
   * what is expected of it is what a new version is held against. Nor is it read, unless the program only looks: what
   * a site shows while its version changes is no news.
   */
  hold(siteId: string, actionId: string, { onlyLooks = false } = {}): void {
    this.held.set(siteId, { actionId, onlyLooks });
  }

  release(siteId: string): void {
    this.held.delete(siteId);
  }

  assertFree(siteId: string): void {
    if (this.holderOf(siteId) !== null) {
      throw conflict(
        "outside_site_busy",
        "The program on the server of this site is at work. Wait until that is over.",
      );
    }
  }

  /** Looks at a site and tells nobody. What is worth keeping of it is for {@link keep}. */
  look(site: SiteRow, signal: AbortSignal): Promise<OutsideLook> {
    const target = { ...site, expectations: expectationsOf(site) };
    return readSite(this.deps, target, signal, { reach: this.reach, ...this.pace });
  }

  /**
   * Looks a site over for something else than what is expected of it, and keeps none of it. Null while somebody is
   * reading it, or its program is at work: it is asked one thing at a time, whoever wants to know.
   */
  async lookFor(
    site: SiteRow,
    expectations: readonly OutsideExpectation[],
    actionId: string,
    signal: AbortSignal,
  ): Promise<OutsideLook | null> {
    if (this.readerOf(site.id) !== null || this.holderOf(site.id) !== null) {
      return null;
    }
    this.reading.set(site.id, { actionId });
    try {
      const both = AbortSignal.any([signal, this.stopping.signal]);
      return await readSite(this.deps, { ...site, expectations }, both, { reach: this.reach, ...this.pace });
    } finally {
      this.reading.delete(site.id);
    }
  }

  /** Writes down what was found, as of a reading that somebody asked for, and tells what is news in it. */
  keep(site: SiteRow, look: OutsideLook, asked: Asked): ReadingRow | null {
    const noted = noteReading(this.deps, site, look, asked);
    if (noted !== null && site.notify) {
      tell(this.deps, site, noted.reading, noted.news);
    }
    return noted?.reading ?? null;
  }

  /** Refuses whoever would read it at the same time as somebody else. */
  assertUnread(siteId: string): void {
    this.assertFree(siteId);
    if (this.readerOf(siteId) !== null) {
      throw conflict(
        "outside_site_busy",
        "This site is being read already. What is found will be there in a moment.",
      );
    }
  }

  ask(site: SiteRow, askedBy: string): ActionRow {
    this.assertUnread(site.id);
    const since = this.deps.now() - (lastReading(this.deps.db, site.id)?.until.getTime() ?? 0);
    if (since < OUTSIDE_WAIT_SECONDS * 1000) {
      throw tooManyRequests(Math.ceil((OUTSIDE_WAIT_SECONDS * 1000 - since) / 1000));
    }
    this.turn = (this.turn + 1) % LANES;
    const action = this.deps.actions.enqueue({
      type: "outside.read",
      title: `Look at ${site.name} from outside`,
      lane: `outside-${this.turn}`,
      run: async (ctx) => {
        try {
          ctx.log(
            `Reading https://${site.host}, one address at a time. What is not as expected is read twice.`,
          );
          const signal = AbortSignal.any([ctx.signal, this.stopping.signal]);
          const reading = await this.read(site.id, { trigger: "asked", askedBy }, signal);
          for (const finding of reading?.findings ?? []) {
            ctx.log(`${STATES[finding.state]} ${describeOutsideFinding(finding, "en")}`);
          }
        } finally {
          this.reading.delete(site.id);
        }
      },
    });
    // It can only start on a later turn, so nothing runs before this is known.
    this.reading.set(site.id, { actionId: action.id });
    return action;
  }

  private async followSchedules(): Promise<void> {
    while (!this.stopping.signal.aborted && !isBeingRestored(this.deps)) {
      const site = nextDueSite(this.deps.db, new Date(this.deps.now()));
      if (site === undefined) {
        return;
      }
      // Written first, so that a panel that stops halfway doesn't begin with the same one for ever.
      changeSite(this.deps.db, site.id, { nextAt: nextAtOf(site.schedule, this.deps.now()) });
      const holder = this.holderOf(site.id);
      if (holder !== null && !holder.onlyLooks) {
        // What is read once a day is not left out for that day: its turn comes when the program is done.
        changeSite(this.deps.db, site.id, { nextAt: new Date(this.deps.now() + PUT_OFF_MS) });
        continue;
      }
      if (this.readerOf(site.id) !== null) {
        continue;
      }
      this.reading.set(site.id, { actionId: null });
      try {
        await this.read(site.id, { trigger: "schedule", askedBy: null }, this.stopping.signal);
      } catch (error) {
        if (!this.stopping.signal.aborted) {
          this.deps.logger.warn({ err: error, site: site.id }, "Could not read a site elsewhere");
        }
      } finally {
        this.reading.delete(site.id);
      }
    }
  }

  /** Null when the site is no longer there to be read. */
  private async read(siteId: string, asked: Asked, signal: AbortSignal): Promise<OutsideReading | null> {
    const site = findSite(this.deps.db, siteId);
    if (site === undefined) {
      return null;
    }
    const reading = this.keep(site, await this.look(site, signal), asked);
    return reading === null ? null : toReading(reading);
  }
}

const STATES: Record<OutsideState, string> = { held: "[ok]", broken: "[not ok]", unmeasured: "[?]" };

const instances = new WeakMap<AppDeps, OutsideSites>();

export function outsideSitesOf(deps: AppDeps): OutsideSites {
  const known = instances.get(deps) ?? new OutsideSites(deps);
  instances.set(deps, known);
  return known;
}

const nextAtOf = (schedule: string | null, now: number): Date | null =>
  schedule === null ? null : new Date(nextRunFrom(schedule, now));

/** Those this version knows of: what a later one wrote before a return to this one is left out. */
const expectationsOf = (site: SiteRow): OutsideExpectation[] =>
  site.expectations.flatMap((one) => {
    const read = outsideExpectation.safeParse(one);
    return read.success ? [read.data] : [];
  });

/**
 * Writes down what was found. Found again as it was, it goes with the reading before, which then holds until now:
 * what is kept is what changed, and when.
 */
function noteReading(
  { db }: AppDeps,
  { id: siteId, host }: SiteRow,
  look: OutsideLook,
  { trigger, askedBy }: Asked,
): { reading: ReadingRow; news: News } | null {
  return db.transaction((tx) => {
    const site = findSite(tx, siteId);
    // Gone, or somewhere else by now: what was found is of another site.
    if (site === undefined || site.host !== host) {
      return null;
    }
    const at = new Date(look.at);
    const last = lastReading(tx, siteId);
    const before = new Map(last?.findings.map((finding) => [finding.key, finding]));
    const { news, told } = newsOf(site.told, look.findings, new Set(before.keys()), trigger === "asked");
    changeSite(tx, siteId, { told });

    const same =
      last !== undefined &&
      last.findings.length === look.findings.length &&
      look.findings.every(({ key, state, seen }) => {
        const was = before.get(key);
        return was?.state === state && was.seen === seen;
      });
    const findings = look.findings.map((finding) => {
      const was = before.get(finding.key);
      return {
        ...finding,
        since: was?.state === finding.state ? was.since : look.at,
        changed: same ? (was?.changed ?? false) : was !== undefined && was.state !== finding.state,
      };
    });
    const row = { until: at, trigger, askedBy, verdict: outsideVerdict(findings), findings };
    const reading = same
      ? changeReading(tx, last.id, { ...row, times: last.times + 1 })
      : addReading(tx, { ...row, siteId, at, times: 1 });
    return { reading, news };
  });
}

function tell(deps: AppDeps, site: SiteRow, { id, times }: ReadingRow, news: News): void {
  const parts = partsOf(news);
  if (parts.length === 0) {
    return;
  }
  const { url } = getPanelDomainSettings(deps);
  const more = [
    `https://${site.host}`,
    ...(site.reference === null ? [] : [`Reference: ${site.reference}`]),
    ...(url === null ? [] : [`${url}/settings/outside-sites/${site.id}`]),
  ];
  emitSummary(
    deps,
    { id: `outside:${site.id}:${id}:${times}`, about: site.name, more: more.join("\n") },
    parts,
  );
}

const iso = (at: Date): string => at.toISOString();

const toReading = ({ siteId: _, at, until, ...row }: ReadingRow): OutsideReading => ({
  ...row,
  at: iso(at),
  until: iso(until),
});

function toSite(deps: AppDeps, site: SiteRow, last: ReadingRow | undefined): OutsideSite {
  const { projectName, nextAt, changedAt, told: _, ...row } = site;
  const reader = outsideSitesOf(deps).readerOf(site.id);
  const count = (state: OutsideState) =>
    last?.findings.filter((finding) => finding.state === state).length ?? 0;
  return {
    ...row,
    expectations: expectationsOf(site),
    project: projectName,
    nextAt: nextAt === null ? null : iso(nextAt),
    reading: reader,
    atWork: outsideSitesOf(deps).holderOf(site.id)?.actionId ?? null,
    last:
      last === undefined
        ? null
        : {
            at: iso(last.until),
            verdict: last.verdict,
            held: count("held"),
            broken: count("broken"),
            unmeasured: count("unmeasured"),
          },
    changedAt: iso(changedAt),
  };
}

export function requireSite(deps: AppDeps, id: string): SiteRow {
  const site = findSite(deps.db, id);
  if (site === undefined) {
    throw notFound("No such site.");
  }
  return site;
}

export function listOutsideSites(deps: AppDeps): OutsideSite[] {
  const last = lastReadings(deps.db);
  return listSites(deps.db).map((site) => toSite(deps, site, last.get(site.id)));
}

export const findOutsideSite = (deps: AppDeps, id: string): OutsideSite =>
  toSite(deps, requireSite(deps, id), lastReading(deps.db, id));

export function readingsOf(
  deps: AppDeps,
  id: string,
  query: { limit: number; before?: number | undefined },
): OutsideReadingPage {
  requireSite(deps, id);
  const rows = listReadings(deps.db, id, { ...query, limit: query.limit + 1 });
  const readings = rows.slice(0, query.limit).map(toReading);
  return { readings, next: rows.length > query.limit ? (readings.at(-1)?.id ?? null) : null };
}

export const askReading = (deps: AppDeps, id: string, askedBy: string): ActionRow =>
  outsideSitesOf(deps).ask(requireSite(deps, id), askedBy);

/** Adds a site, or changes all of one when `id` says which. */
export function saveOutsideSite(
  deps: AppDeps,
  id: string | null,
  request: z.output<typeof saveOutsideSiteRequest>,
  actorEmail: string,
): OutsideSite {
  if (id !== null) {
    outsideSitesOf(deps).assertFree(id);
  }
  const { project, ...given } = request;
  const now = deps.now();
  const saved = deps.db.transaction((tx) => {
    const before = id === null ? undefined : findSite(tx, id);
    if (id !== null && before === undefined) {
      throw notFound("No such site.");
    }
    const namesake = findSiteNamed(tx, given.name);
    if (namesake !== undefined && namesake.id !== id) {
      throw badRequest("validation_failed", "Some fields need attention.", {
        name: "Another site has this name",
      });
    }
    if (project !== null && findProject(tx, project) === undefined) {
      throw badRequest("validation_failed", "Some fields need attention.", { project: "No such project" });
    }
    const fields = {
      ...given,
      projectName: project,
      // A schedule that stays keeps its turn, however often the rest is changed.
      nextAt:
        before !== undefined && before.schedule === given.schedule
          ? before.nextAt
          : nextAtOf(given.schedule, now),
      changedBy: actorEmail,
      changedAt: new Date(now),
    };
    if (before === undefined) {
      if (countSites(tx) >= MAX_OUTSIDE_SITES) {
        throw conflict("outside_sites_full", `This panel looks at ${MAX_OUTSIDE_SITES} sites at most.`);
      }
      return addSite(tx, { ...fields, id: nanoid(), told: NOTHING_TOLD });
    }
    const moved = before.host !== given.host;
    if (moved && hasProgram(tx, before.id)) {
      throw badRequest("validation_failed", "Some fields need attention.", {
        host: `New versions of ${before.host} are put online from here. Add the other address as a site of its own`,
      });
    }
    if (moved) {
      forgetReadings(tx, before.id);
    }
    const keys = new Set(given.expectations.map(outsideExpectationKey));
    const broken = Object.entries(before.told.broken).filter(([key]) => keys.has(key));
    const told = moved ? NOTHING_TOLD : { ...before.told, broken: Object.fromEntries(broken) };
    changeSite(tx, before.id, { ...fields, told });
    return { ...before, ...fields, told };
  });
  const amount = given.expectations.length;
  deps.actions.record({
    type: "outside.save",
    title: `${id === null ? "Look" : "Change how the panel looks"} at ${given.name} from outside: ${amount} ${
      amount === 1 ? "thing is" : "things are"
    } expected of ${given.host}`,
    actorEmail,
  });
  return toSite(deps, saved, lastReading(deps.db, saved.id));
}

export function removeOutsideSite(deps: AppDeps, id: string, actorEmail: string): void {
  const site = requireSite(deps, id);
  outsideSitesOf(deps).assertFree(id);
  dropSite(deps.db, id);
  deps.actions.record({
    type: "outside.remove",
    title: `Look at ${site.name} from outside no more`,
    actorEmail,
  });
}
