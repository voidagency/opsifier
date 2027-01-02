import { isDeepStrictEqual } from "node:util";
import {
  defaultOutsideHandoverSettings,
  describeOutsideFinding,
  describeOutsideHandover,
  type HandOverRequest,
  MAX_OUTSIDE_HANDOVERS,
  type OutsideExpectation,
  type OutsideHandover,
  type OutsideHandoverSettings,
  type OutsideHandoverTable,
  outsideExpectation,
  outsideHandoverSettings,
  type saveOutsideHandoverRequest,
} from "@opsifier/contract";
import { nanoid } from "nanoid";
import { z } from "zod";
import type { ActionContext, ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { badRequest, conflict, notFound } from "../../core/errors";
import { findAction } from "../actions/repo";
import { nextRunFrom } from "../backups/service";
import { emitSummary } from "../notifications/service";
import { outsideDeliveriesOf } from "../outside-deliveries/service";
import { findSite, listSites, type SiteRow } from "../outside-sites/repo";
import { outsideSitesOf, requireSite } from "../outside-sites/service";
import { getPanelDomainSettings } from "../server/settings";
import { isBeingRestored } from "../server-backup/service";
import { getSetting, putSetting } from "../system/repo";
import { monthlyPart } from "./news";
import {
  addHandover,
  changeHandover,
  countHandovers,
  dropHandover,
  findHandover,
  findHandoverOf,
  type HandoverRow,
  listGiven,
  listHandovers,
} from "./repo";
import { signId, standingsOf } from "./standing";

const TICK_MS = 60_000;
/** After a restart, there is more pressing work than looking at what others installed. */
const BOOT_GRACE_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
/** How many of one site are looked for at once. What came before those was installed or given up long ago. */
const LOOKED_FOR = 10;

const SETTINGS_KEY = "outside_handovers";
const kept = outsideHandoverSettings.extend({ nextAt: z.number().int().nullable() });
type Kept = z.infer<typeof kept>;

function readSettings({ db }: AppDeps): Kept {
  const read = kept.safeParse(getSetting(db, SETTINGS_KEY));
  return read.success ? read.data : { ...defaultOutsideHandoverSettings, nextAt: null };
}

/** In the morning of that day, by the clock of the server, once the night's own work is over. */
const nextLook = (day: number | null, now: number): number | null =>
  day === null ? null : nextRunFrom(`0 7 ${day} * *`, now);

export function saveHandoverSettings(
  deps: AppDeps,
  settings: OutsideHandoverSettings,
  actorEmail: string,
): OutsideHandoverTable {
  const before = readSettings(deps);
  const now = deps.now();
  const nextAt = before.day === settings.day ? before.nextAt : nextLook(settings.day, now);
  putSetting(deps.db, SETTINGS_KEY, { ...settings, nextAt }, new Date(now));
  deps.actions.record({
    type: "outside.handovers",
    title:
      settings.day === null
        ? "Look no more each month for the versions that were handed over"
        : `Look for the versions that were handed over on day ${settings.day} of each month`,
    actorEmail,
  });
  return handoverTable(deps);
}

/** What one panel is doing about what it handed over. */
export class OutsideHandovers {
  bootGraceMs = BOOT_GRACE_MS;
  private readonly startedAt: number;
  private timer: NodeJS.Timeout | undefined;
  private current: string | null = null;

  constructor(private readonly deps: AppDeps) {
    this.startedAt = deps.now();
  }

  start(): void {
    this.stop();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  tick(): void {
    const { deps } = this;
    const settings = readSettings(deps);
    const now = deps.now();
    if (
      settings.nextAt === null ||
      settings.nextAt > now ||
      now < this.startedAt + this.bootGraceMs ||
      this.looking() !== null ||
      isBeingRestored(deps)
    ) {
      return;
    }
    // Written first, so that a panel that stops halfway doesn't begin again for ever.
    putSetting(deps.db, SETTINGS_KEY, { ...settings, nextAt: nextLook(settings.day, now) }, new Date(now));
    this.ask(null, { tells: true });
  }

  /** The Action that looks for them, if one does. One that was cancelled before its turn came says nothing of it. */
  looking(): string | null {
    const action = this.current === null ? undefined : findAction(this.deps.db, this.current);
    if (action === undefined || !["queued", "running"].includes(this.deps.actions.current(action).status)) {
      this.current = null;
    }
    return this.current;
  }

  /** Looks at one site, or at all that were handed something. Only what nobody asked for is told to the channels. */
  ask(only: SiteRow | null, { tells = false } = {}): ActionRow {
    const { deps } = this;
    if (this.looking() !== null) {
      throw conflict(
        "outside_handovers_busy",
        "The sites are being looked at already. Wait until that is over.",
      );
    }
    if (only !== null) {
      outsideSitesOf(deps).assertUnread(only.id);
      if (!listHandovers(deps.db, only.id).some(({ handedAt }) => handedAt !== null)) {
        throw conflict("outside_nothing_handed", `Nothing was handed over for ${only.name} yet.`);
      }
    } else if (!tells && listGiven(deps.db).length === 0) {
      throw conflict("outside_nothing_handed", "Nothing was handed over yet.");
    }
    const action = deps.actions.enqueue({
      type: "outside.handovers",
      title:
        only === null
          ? "Look for the versions that were handed over"
          : `Look for the versions of ${only.name} that were handed over`,
      lane: "outside-handovers",
      run: async (ctx) => {
        await this.look(only, ctx);
        if (tells) {
          this.tell(ctx.id);
        }
      },
    });
    this.current = action.id;
    return action;
  }

  private async look(only: SiteRow | null, ctx: ActionContext): Promise<void> {
    const { db } = this.deps;
    const given = new Set(listGiven(db).map(({ siteId }) => siteId));
    const sites = only === null ? listSites(db).filter(({ id }) => given.has(id)) : [only];
    if (sites.length === 0) {
      ctx.log("Nothing was handed over yet.");
    }
    // One that is busy has a second chance once the others are done.
    const busy: SiteRow[] = [];
    for (const site of sites) {
      if (!(await this.lookAt(site, ctx))) {
        busy.push(site);
      }
    }
    for (const site of busy) {
      if (!(await this.lookAt(site, ctx))) {
        ctx.log(`${site.name} is being read, or its program is at work. What was seen of it before stays.`);
      }
    }
  }

  /** False when somebody is at it already. */
  private async lookAt({ id, host }: SiteRow, ctx: ActionContext): Promise<boolean> {
    const { deps } = this;
    ctx.signal.throwIfAborted();
    const site = findSite(deps.db, id);
    const given = listHandovers(deps.db, id).filter(({ handedAt }) => handedAt !== null);
    if (site === undefined || site.host !== host) {
      return true;
    }
    const recent = given.slice(0, LOOKED_FOR);
    const signs = new Map(recent.flatMap((row) => signsOf(row).map((sign) => [signId(sign), sign] as const)));
    ctx.log(`${site.name}, https://${site.host}`);
    let running: string | null = null;
    try {
      running = await outsideDeliveriesOf(deps).versionFor(site, ctx);
    } catch (error) {
      ctx.signal.throwIfAborted();
      ctx.log(
        `Its program did not say which version runs: ${error instanceof Error ? error.message : error}`,
      );
    }
    const look =
      signs.size === 0
        ? { at: new Date(deps.now()).toISOString(), findings: [] }
        : await outsideSitesOf(deps).lookFor(site, [...signs.values()], ctx.id, ctx.signal);
    if (look === null) {
      return false;
    }
    const standings = standingsOf(
      recent.map((row) => ({ ...row, signs: signsOf(row), wasThere: row.installedAt !== null })),
      // What was found comes in the order of what was asked.
      {
        running,
        findings: new Map(
          [...signs.keys()].flatMap((sign, place) => {
            const finding = look.findings[place];
            return finding === undefined ? [] : [[sign, finding] as const];
          }),
        ),
      },
    );
    const isReplaced = standings.some(({ standing }) => standing === "installed");
    for (const { id: handoverId, standing, findings } of standings) {
      const row = recent.find((one) => one.id === handoverId) as HandoverRow;
      const seen = { at: look.at, standing, running, findings };
      const installedAt = row.installedAt ?? (standing === "installed" ? new Date(look.at) : null);
      // Somebody may have changed what tells it from the one before, or dropped it, while the site was looked at.
      const now = findHandover(deps.db, id, handoverId);
      if (now === undefined || !isDeepStrictEqual(now.signs, row.signs)) {
        continue;
      }
      changeHandover(deps.db, handoverId, { seen, installedAt });
      ctx.log(`- ${describeOutsideHandover({ ...toHandover({ ...now, seen }, 0, 0) }, "en")}`);
      for (const finding of findings.filter(({ state }) => state !== "held" && standing !== "passed")) {
        ctx.log(`  ${describeOutsideFinding(finding, "en")}`);
      }
    }
    for (const row of isReplaced ? given.slice(LOOKED_FOR) : []) {
      changeHandover(deps.db, row.id, {
        seen: { at: look.at, standing: "passed", running, findings: [] },
      });
    }
    return true;
  }

  private tell(actionId: string): void {
    const part = monthlyPart(handoverTable(this.deps).handovers);
    if (part === null) {
      return;
    }
    const { url } = getPanelDomainSettings(this.deps);
    emitSummary(
      this.deps,
      {
        id: `outside-handovers:${actionId}`,
        about: "Versions handed over",
        more:
          url === null
            ? "The page of the sites elsewhere has them all."
            : `${url}/settings/outside-sites/handovers`,
      },
      [part],
    );
  }
}

const instances = new WeakMap<AppDeps, OutsideHandovers>();

export function outsideHandoversOf(deps: AppDeps): OutsideHandovers {
  const known = instances.get(deps) ?? new OutsideHandovers(deps);
  instances.set(deps, known);
  return known;
}

/** Those this version knows of: what a later one wrote before a return to this one is left out. */
const signsOf = ({ signs }: HandoverRow): OutsideExpectation[] =>
  signs.flatMap((one) => {
    const read = outsideExpectation.safeParse(one);
    return read.success ? [read.data] : [];
  });

const iso = (at: Date | null): string | null => at?.toISOString() ?? null;

function toHandover(row: HandoverRow, days: number, now: number): OutsideHandover {
  const { siteId: _, handedAt, installedAt, changedAt, ...rest } = row;
  const isThere = row.seen?.standing === "installed" || row.seen?.standing === "passed";
  return {
    ...rest,
    signs: signsOf(row),
    handedAt: iso(handedAt),
    installedAt: iso(installedAt),
    late: handedAt !== null && !isThere && handedAt.getTime() + days * DAY_MS <= now,
    changedAt: changedAt.toISOString(),
  };
}

const shown = (deps: AppDeps, row: HandoverRow): OutsideHandover =>
  toHandover(row, readSettings(deps).days, deps.now());

export function handoverTable(deps: AppDeps): OutsideHandoverTable {
  const { nextAt, ...settings } = readSettings(deps);
  const sites = new Map(listSites(deps.db).map(({ id, name, host }) => [id, { id, name, host }]));
  return {
    settings,
    nextAt: nextAt === null ? null : new Date(nextAt).toISOString(),
    looking: outsideHandoversOf(deps).looking(),
    handovers: listGiven(deps.db).flatMap((row) => {
      const site = sites.get(row.siteId);
      return site === undefined ? [] : [{ ...toHandover(row, settings.days, deps.now()), site }];
    }),
  };
}

export function handoversOf(deps: AppDeps, siteId: string): OutsideHandover[] {
  requireSite(deps, siteId);
  return listHandovers(deps.db, siteId).map((row) => shown(deps, row));
}

function requireHandover(deps: AppDeps, siteId: string, id: string): HandoverRow {
  requireSite(deps, siteId);
  const row = findHandover(deps.db, siteId, id);
  if (row === undefined) {
    throw notFound("No such version was handed over.");
  }
  return row;
}

/** Writes one, or changes all of it when `id` says which. */
export function saveHandover(
  deps: AppDeps,
  siteId: string,
  id: string | null,
  request: z.output<typeof saveOutsideHandoverRequest>,
  changedBy: string,
): OutsideHandover {
  const site = requireSite(deps, siteId);
  const before = id === null ? null : requireHandover(deps, siteId, id);
  const namesake = findHandoverOf(deps.db, siteId, request.version);
  if (namesake !== undefined && namesake.id !== id) {
    throw badRequest("validation_failed", "Some fields need attention.", {
      version: "This version was written down already",
    });
  }
  const { signs, ...document } = request;
  const changed = { changedBy, changedAt: new Date(deps.now()) };
  if (before === null) {
    if (countHandovers(deps.db, siteId) >= MAX_OUTSIDE_HANDOVERS) {
      throw conflict(
        "outside_handovers_full",
        `${MAX_OUTSIDE_HANDOVERS} versions are kept for one site. Remove one that is of no use any more.`,
      );
    }
    const row = addHandover(deps.db, {
      ...request,
      ...changed,
      id: nanoid(),
      siteId,
      handedAt: null,
      handedBy: null,
      seen: null,
      installedAt: null,
    });
    deps.actions.record({
      type: "outside.handover",
      title: `Write how ${request.version} of ${site.name} is installed`,
      actorEmail: changedBy,
    });
    return shown(deps, row);
  }
  const { version, brings, reference, steps, checks, back, proofs } = before;
  if (
    before.handedAt !== null &&
    !isDeepStrictEqual({ version, brings, reference, steps, checks, back, proofs }, document)
  ) {
    throw conflict(
      "outside_handover_given",
      "It was handed over as it is. Only what tells it from the version before can change: write another version for the rest.",
    );
  }
  // What was seen was looked for by other signs.
  const isSame = isDeepStrictEqual(before.signs, signs);
  const row = changeHandover(deps.db, before.id, {
    ...request,
    ...changed,
    ...(isSame ? {} : { seen: null, installedAt: null }),
  });
  return shown(deps, row ?? before);
}

export function handOver(
  deps: AppDeps,
  siteId: string,
  id: string,
  { at }: Required<HandOverRequest>,
  handedBy: string,
): OutsideHandover {
  const site = requireSite(deps, siteId);
  const before = requireHandover(deps, siteId, id);
  const now = deps.now();
  const handedAt = at === null || at === undefined ? now : Date.parse(at);
  if (handedAt > now) {
    throw badRequest("validation_failed", "Some fields need attention.", { at: "This day is still to come" });
  }
  const row = changeHandover(deps.db, id, { handedAt: new Date(handedAt), handedBy });
  deps.actions.record({
    type: "outside.handover",
    title: `${before.version} of ${site.name} was handed over on ${new Date(handedAt).toISOString().slice(0, 10)}`,
    actorEmail: handedBy,
  });
  return shown(deps, row ?? before);
}

export function removeHandover(deps: AppDeps, siteId: string, id: string, actorEmail: string): void {
  const site = requireSite(deps, siteId);
  const { version } = requireHandover(deps, siteId, id);
  dropHandover(deps.db, id);
  deps.actions.record({
    type: "outside.handover",
    title: `Remove how ${version} of ${site.name} is installed`,
    actorEmail,
  });
}
