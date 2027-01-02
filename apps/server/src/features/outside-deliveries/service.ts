import { createHash, randomBytes } from "node:crypto";
import {
  describeOutsideDelivery,
  describeOutsideFinding,
  isOutsideVersion,
  OUTSIDE_SILENCE_SECONDS,
  type OutsideDelivery,
  type OutsideDeliveryList,
  type OutsideProgram,
  type OutsideProgramKey,
  type OutsideProgramStanding,
  type OutsideProgramState,
  type outsideDeliveryRequest,
  outsideExpectationKey,
  type saveOutsideProgramRequest,
  usesSaved,
} from "@opsifier/contract";
import type { z } from "zod";
import type { ActionContext, ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { isDatabaseFailure } from "../../core/db";
import { badRequest, conflict, notFound, unauthorized } from "../../core/errors";
import { findAction } from "../actions/repo";
import { emitEvent } from "../notifications/service";
import { findSite, type SiteRow } from "../outside-sites/repo";
import { outsideSitesOf, requireSite } from "../outside-sites/service";
import { getPanelDomainSettings } from "../server/settings";
import { Delivery, linesOf, versionIn, versionJob } from "./course";
import { Exchange } from "./exchange";
import { digestOf, folderOf, keyFile, mostSent, programText, sourceOf } from "./program";
import {
  addDelivery,
  addProgram,
  changeDelivery,
  changeProgram,
  type DeliveryRow,
  dropProgram,
  findDelivery,
  findProgram,
  findProgramByKey,
  listDeliveries,
  type ProgramRow,
  runningDeliveries,
} from "./repo";

const KEY_PREFIX = "ops_site_";
const SILENCE_MS = OUTSIDE_SILENCE_SECONDS * 1000;
/** A program asks every few seconds while it is at work. That it is still there is not worth a write each time. */
const SEEN_MS = 30_000;
/** How many servers that ask with one key are told apart. */
const MAX_ASKERS = 20;

/** What a program says each time it asks. */
export interface Told {
  digest: string;
  who: string;
  known: string;
  code: number | null;
  said: string;
}

/** What one panel is putting online elsewhere. */
export class OutsideDeliveries {
  readonly exchange: Exchange;
  /** Between two looks at a site. A test has no time for it. */
  lookAgainMs: number | undefined;
  /** Who asked for each site lately, and when. The last of them comes last. */
  private readonly askers = new Map<string, Map<string, number>>();

  constructor(private readonly deps: AppDeps) {
    this.exchange = new Exchange(deps.now, () => deps.actions.isStopping());
  }

  /** What a program that asks is told, once it has shown its key. */
  turn(program: ProgramRow, { digest, who, known, code, said }: Told): string {
    const { siteId, seenAt, seenDigest } = program;
    const now = new Date(this.deps.now());
    const since = seenAt === null ? Number.POSITIVE_INFINITY : now.getTime() - seenAt.getTime();
    const isTwice = this.isOneOfTwo(siteId, who);
    if (isTwice || seenDigest !== digest || since >= SEEN_MS) {
      changeProgram(this.deps.db, siteId, {
        seenAt: now,
        seenDigest: digest,
        ...(isTwice ? { seenTwiceAt: now } : {}),
      });
    }
    if (!this.exchange.isOpen(siteId)) {
      this.concludeForgotten(siteId);
    }
    if (digest !== program.digest) {
      return "rest\n";
    }
    const done = code === null ? null : { exitCode: code, output: said.slice(-mostSent(program.steps)) };
    return this.exchange.turn(siteId, { who, known, done });
  }

  /**
   * Whether another server asks as well: this one has asked before, and another has since. One that was started again,
   * or that the site moved to, takes the place of the one before, which is never heard of again.
   */
  private isOneOfTwo(siteId: string, who: string): boolean {
    const now = this.deps.now();
    const lately = [...(this.askers.get(siteId) ?? [])].filter(([, at]) => now - at <= SILENCE_MS);
    const others = lately.filter(([one]) => one !== who);
    this.askers.set(siteId, new Map([...others.slice(1 - MAX_ASKERS), [who, now]]));
    return others.length < lately.length && lately.at(-1)?.[0] !== who;
  }

  /** Once its key is another, whoever asked with the one before has nothing to do with whoever asks from now on. */
  forgetAskers(siteId: string): void {
    this.askers.delete(siteId);
  }

  stateOf(program: ProgramRow): OutsideProgramState {
    const { keyHash, seenAt, seenDigest, seenTwiceAt, steps } = program;
    const isRecent = (at: Date) => this.deps.now() - at.getTime() <= SILENCE_MS;
    const standing = (): OutsideProgramStanding => {
      if (keyHash === null) {
        return "no_key";
      }
      if (seenAt === null) {
        return "never_seen";
      }
      if (!isRecent(seenAt) && !this.exchange.isBusy(program.siteId)) {
        return "silent";
      }
      if (seenTwiceAt !== null && isRecent(seenTwiceAt)) {
        return "two_servers";
      }
      return seenDigest === program.digest ? "ready" : "other_program";
    };
    return {
      standing: standing(),
      delivers: steps.deliver !== null,
      counts: steps.logs !== null,
      seenAt: seenAt?.toISOString() ?? null,
      version: program.version,
      versionAt: program.versionAt?.toISOString() ?? null,
      versions: program.versions,
    };
  }

  /** Begins one, once everything that can be known beforehand speaks for it. */
  begin(
    site: SiteRow,
    program: ProgramRow,
    asked: Pick<DeliveryRow, "kind" | "version" | "note" | "askedBy"> & Partial<DeliveryRow>,
  ): ActionRow {
    const { deps } = this;
    const sites = outsideSitesOf(deps);
    this.assertReady(site, program);
    const action = deps.actions.enqueue({
      type: "outside.deliver",
      title:
        asked.kind === "deliver"
          ? `Put ${asked.version} of ${site.name} online`
          : `Bring ${site.name} back to ${asked.version}`,
      lane: laneOf(site),
      run: async (ctx) => {
        try {
          const ended = await new Delivery(
            deps,
            {
              site,
              program,
              row,
              exchange: this.exchange,
              lookAgainMs: this.lookAgainMs,
              isAlone: () => this.standingOf(site.id) !== "two_servers",
            },
            ctx,
          ).run();
          tellEnd(deps, site, ended);
          const sentence = describeOutsideDelivery(ended, "en");
          if (ended.status !== "delivered" && ended.reason !== "same_version") {
            throw new Error(sentence);
          }
          ctx.log(sentence);
        } catch (error) {
          // A mistake of the panel's own leaves it in the middle. When the panel stops, its next start says so.
          if (!deps.actions.isStopping()) {
            this.concludeInterrupted(row.id);
          }
          throw error;
        } finally {
          sites.release(site.id);
        }
      },
    });
    const row: DeliveryRow = {
      previous: null,
      saved: null,
      held: [],
      already: [],
      ...asked,
      id: action.id,
      siteId: site.id,
      status: "running",
      reason: null,
      trouble: null,
      params: {},
      worse: [],
      steps: [],
      at: new Date(deps.now()),
      endedAt: null,
    };
    // The Action can only start on a later turn, so nothing runs before this is known.
    addDelivery(deps.db, row);
    sites.hold(site.id, action.id);
    return action;
  }

  /** Has the program say which version runs, and change nothing: how it is tried once it is there. */
  askVersion(site: SiteRow, program: ProgramRow): ActionRow {
    this.assertReady(site, program, { onlyLooks: true });
    const { deps } = this;
    const sites = outsideSitesOf(deps);
    const action = deps.actions.enqueue({
      type: "outside.version",
      title: `Ask which version of ${site.name} runs`,
      lane: laneOf(site),
      run: async (ctx) => {
        try {
          await this.hearVersion(site, ctx);
        } finally {
          sites.release(site.id);
        }
      },
    });
    sites.hold(site.id, action.id, { onlyLooks: true });
    return action;
  }

  /**
   * The version the program says runs, for an Action that wants to know among other things. Null without a program
   * that can be asked now, whatever keeps it from it.
   */
  async versionFor(site: SiteRow, ctx: ActionContext): Promise<string | null> {
    const sites = outsideSitesOf(this.deps);
    if (sites.holderOf(site.id) !== null || this.standingOf(site.id) !== "ready") {
      return null;
    }
    sites.hold(site.id, ctx.id, { onlyLooks: true });
    try {
      return await this.hearVersion(site, ctx);
    } finally {
      sites.release(site.id);
    }
  }

  private async hearVersion(site: SiteRow, ctx: ActionContext): Promise<string> {
    const { deps, exchange } = this;
    exchange.begin(site.id);
    try {
      ctx.log(exchange.asking(site.id));
      const done = await exchange.have(site.id, versionJob(ctx.id), ctx.signal);
      for (const line of linesOf(done)) {
        ctx.log(line);
      }
      const version = versionIn(done);
      if (version === null) {
        throw new Error(
          done.exitCode === 0
            ? "The last line of its first step has to be a version, and is not."
            : `Its first step failed, with code ${done.exitCode}.`,
        );
      }
      changeProgram(deps.db, site.id, { version, versionAt: new Date(deps.now()) });
      return version;
    } finally {
      exchange.end(site.id);
    }
  }

  /**
   * Refuses whoever asks while the program can't be asked, or is at work already. What puts a version online waits for
   * a reading to be over as well, since it compares with what the site showed before.
   */
  assertReady(site: SiteRow, program: ProgramRow, { onlyLooks = false } = {}): void {
    const sites = outsideSitesOf(this.deps);
    if (onlyLooks) {
      sites.assertFree(site.id);
    } else {
      sites.assertUnread(site.id);
    }
    this.concludeForgotten(site.id);
    const { standing } = this.stateOf(program);
    if (standing !== "ready") {
      throw conflict("outside_program_not_ready", NOT_READY[standing], undefined, { problem: standing });
    }
  }

  private standingOf(siteId: string): OutsideProgramStanding | null {
    const program = findProgram(this.deps.db, siteId);
    return program === undefined ? null : this.stateOf(program).standing;
  }

  /**
   * Those whose Action is over without a word of how they ended: it was cancelled before its turn came, or nothing
   * could be written down any more, on a disk that was full.
   */
  concludeForgotten(siteId: string): void {
    const { db, actions } = this.deps;
    for (const row of runningDeliveries(db).filter((one) => one.siteId === siteId)) {
      const found = findAction(db, row.id);
      const action = found === undefined ? undefined : actions.current(found);
      if (action?.status === "queued" || action?.status === "running") {
        continue;
      }
      if (action?.status === "cancelled" && action.startedAt === null) {
        const { finishedAt } = action;
        changeDelivery(db, row.id, { status: "stopped", reason: "cancelled", endedAt: finishedAt });
      } else {
        this.concludeInterrupted(row.id);
      }
    }
  }

  /**
   * What the panel left in the middle: all of them when it starts, or the one it could not go on with. Nobody knows
   * how it went on over there, which is said as it is: one that had begun anything but a look needs somebody to look.
   */
  concludeInterrupted(only?: string): void {
    for (const row of runningDeliveries(this.deps.db)) {
      if (only !== undefined && row.id !== only) {
        continue;
      }
      const touched = row.steps.some(({ step }) => step !== "current");
      const ended = {
        status: touched ? ("stuck" as const) : ("stopped" as const),
        reason: row.reason ?? ("panel_stopped" as const),
        trouble: touched && row.reason !== null ? ("back_no_news" as const) : null,
        endedAt: new Date(this.deps.now()),
      };
      changeDelivery(this.deps.db, row.id, ended);
      const site = findSite(this.deps.db, row.siteId);
      if (site !== undefined) {
        tellEnd(this.deps, site, { ...row, ...ended });
      }
    }
  }
}

/** One thing at a time for each site, whatever its program does. */
export const laneOf = ({ id }: SiteRow): string => `outside-delivery-${id}`;

const NOT_READY: Record<Exclude<OutsideProgramStanding, "ready">, string> = {
  no_key: "The program of this site has no key yet. Make one, and put both on its server.",
  never_seen: "The program of this site has never asked for anything. Put it on its server first.",
  silent: "Nothing was heard of the server of this site for some minutes.",
  other_program:
    "The program on the server of this site is not the one that is written here. Put this one there.",
  two_servers: "Two servers ask with the key of this site. Give each of them a site and a key of its own.",
};

const instances = new WeakMap<AppDeps, OutsideDeliveries>();

export function outsideDeliveriesOf(deps: AppDeps): OutsideDeliveries {
  const known = instances.get(deps) ?? new OutsideDeliveries(deps);
  instances.set(deps, known);
  return known;
}

/** What people hear of how one ended. One that needs somebody is told whatever the site is set to. */
function tellEnd(deps: AppDeps, site: SiteRow, row: DeliveryRow): void {
  const { status, reason, version, previous } = row;
  const unasked = reason === "cancelled" || reason === "same_version";
  if (status === "running" || (status !== "stuck" && (!site.notify || unasked))) {
    return;
  }
  const headline = {
    delivered: row.kind === "back" ? `${version} is back` : `${version} is online`,
    undone: `${version} did not stay, ${previous} is back`,
    stopped: `${version} was not put online`,
    stuck: `${version} needs somebody to look`,
  }[status];
  const { url } = getPanelDomainSettings(deps);
  const body = [
    describeOutsideDelivery(row, "en"),
    ...row.worse.map((finding) => `- ${describeOutsideFinding(finding, "en")}`),
    `https://${site.host}`,
    ...(row.note === null ? [] : [`Note: ${row.note}`]),
    ...(url === null ? [] : [`${url}/settings/outside-sites/${site.id}`]),
  ].join("\n");
  emitEvent(deps, {
    id: `outside-delivery:${row.id}`,
    name: "outsideSite",
    title: `${site.name}: ${headline}`,
    body,
  });
}

const hashOf = (key: string): string => createHash("sha256").update(key).digest("hex");

/** The program that this key was made for. */
export function programOfKey(deps: AppDeps, key: string | undefined): ProgramRow {
  const program = key?.startsWith(KEY_PREFIX) === true ? findProgramByKey(deps.db, hashOf(key)) : undefined;
  if (program === undefined) {
    throw unauthorized("invalid_token", "This key is not valid. A new one is made in the panel.");
  }
  return program;
}

export function requireProgram(deps: AppDeps, siteId: string): ProgramRow {
  const program = findProgram(deps.db, siteId);
  if (program === undefined) {
    throw notFound("Nobody has written the program of this site yet.");
  }
  return program;
}

/** The same, for one that puts versions online. Another may only count what the log says. */
function requireDelivering(deps: AppDeps, siteId: string): ProgramRow {
  const program = requireProgram(deps, siteId);
  if (program.steps.deliver === null) {
    throw conflict(
      "outside_delivers_nothing",
      "The program of this site puts no version online. Write the steps for that first, and put it there again.",
    );
  }
  return program;
}

/** How the program of a site stands. Null until somebody writes one. */
export function programStateOf(deps: AppDeps, siteId: string): OutsideProgramState | null {
  const program = findProgram(deps.db, siteId);
  return program === undefined ? null : outsideDeliveriesOf(deps).stateOf(program);
}

function toProgram(deps: AppDeps, site: SiteRow, row: ProgramRow): OutsideProgram {
  const { steps, versions, stepMinutes, settleMinutes, text, digest, keyMadeAt, keyMadeBy } = row;
  return {
    steps,
    versions,
    stepMinutes,
    settleMinutes,
    text,
    digest,
    folder: folderOf(site.host),
    source: sourceOf(text),
    key:
      keyMadeAt === null || keyMadeBy === null
        ? null
        : { madeAt: keyMadeAt.toISOString(), madeBy: keyMadeBy },
    state: outsideDeliveriesOf(deps).stateOf(row),
    changedBy: row.changedBy,
    changedAt: row.changedAt.toISOString(),
  };
}

export function readProgram(deps: AppDeps, siteId: string): OutsideProgram {
  const site = requireSite(deps, siteId);
  return toProgram(deps, site, requireProgram(deps, siteId));
}

/** Without the name of the site and the day it was written on, which make no difference to what it does. */
const undated = (text: string): string =>
  text.replace(/^# .*, (\S+: .+, for Opsifier\.)$/m, "# $1").replace(/^# Written by Opsifier on .*$/m, "");

/**
 * Writes the program. One that would do the same as before is left as it is, day included: changing how long a step
 * may take is no reason to have somebody go and replace it.
 */
export function saveProgram(
  deps: AppDeps,
  siteId: string,
  request: z.output<typeof saveOutsideProgramRequest>,
  actorEmail: string,
): OutsideProgram {
  const site = requireSite(deps, siteId);
  outsideSitesOf(deps).assertFree(siteId);
  const { url: panelUrl } = getPanelDomainSettings(deps);
  if (panelUrl === null) {
    throw conflict(
      "no_panel_address",
      "Give the panel an address first: the program has to know where to ask.",
    );
  }
  const at = new Date(deps.now());
  const before = findProgram(deps.db, siteId);
  const { steps, versions } = request;
  const written = programText({ name: site.name, host: site.host, panelUrl, steps, versions, at });
  const text = before !== undefined && undated(before.text) === undated(written) ? before.text : written;
  const fields = { ...request, text, digest: digestOf(text), changedBy: actorEmail, changedAt: at };
  const saved =
    before === undefined
      ? addProgram(deps.db, { ...fields, siteId })
      : (changeProgram(deps.db, siteId, fields) ?? requireProgram(deps, siteId));
  deps.actions.record({
    type: "outside.program",
    title: `${before === undefined ? "Write" : "Change"} the program of ${site.name}`,
    actorEmail,
  });
  return toProgram(deps, site, saved);
}

/** The key is shown here and nowhere else. The one before it is worth nothing from now on. */
export function renewKey(deps: AppDeps, siteId: string, actorEmail: string): OutsideProgramKey {
  const site = requireSite(deps, siteId);
  requireProgram(deps, siteId);
  outsideSitesOf(deps).assertFree(siteId);
  const key = `${KEY_PREFIX}${randomBytes(24).toString("hex")}`;
  changeProgram(deps.db, siteId, {
    keyHash: hashOf(key),
    keyMadeAt: new Date(deps.now()),
    keyMadeBy: actorEmail,
    seenAt: null,
    seenDigest: null,
    seenTwiceAt: null,
  });
  outsideDeliveriesOf(deps).forgetAskers(siteId);
  deps.actions.record({
    type: "outside.program",
    title: `Make a key for the program of ${site.name}`,
    actorEmail,
  });
  return { text: keyFile(site.name, key) };
}

export function removeProgram(deps: AppDeps, siteId: string, actorEmail: string): void {
  const site = requireSite(deps, siteId);
  requireProgram(deps, siteId);
  outsideSitesOf(deps).assertFree(siteId);
  dropProgram(deps.db, siteId);
  outsideDeliveriesOf(deps).forgetAskers(siteId);
  deps.actions.record({
    type: "outside.program",
    title: `Remove the program of ${site.name}`,
    actorEmail,
  });
}

/**
 * The last one that changed something, and is over, is the only one there is a way back from. It still is when going
 * back from it went wrong: somebody may have put right what was in the way.
 */
function returnable(rows: readonly DeliveryRow[]): string | null {
  const last = rows.find(
    ({ kind, status }) =>
      status !== "stopped" && status !== "undone" && !(kind === "back" && status === "stuck"),
  );
  return last !== undefined &&
    last.kind === "deliver" &&
    (last.status === "delivered" || last.status === "stuck") &&
    last.previous !== null
    ? last.id
    : null;
}

export function deliveriesOf(deps: AppDeps, siteId: string, limit: number): OutsideDeliveryList {
  requireSite(deps, siteId);
  try {
    outsideDeliveriesOf(deps).concludeForgotten(siteId);
  } catch (error) {
    // They can be read all the same while nothing can be written.
    if (!isDatabaseFailure(error)) {
      throw error;
    }
  }
  const program = findProgram(deps.db, siteId);
  const rows = listDeliveries(deps.db, siteId, limit);
  const back = program === undefined || program.steps.deliver === null ? null : returnable(rows);
  return {
    program: programStateOf(deps, siteId),
    deliveries: rows.map(
      ({ siteId: _, saved: __, held: ___, at, endedAt, ...row }): OutsideDelivery => ({
        ...row,
        at: at.toISOString(),
        endedAt: endedAt?.toISOString() ?? null,
        canGoBack: row.id === back,
      }),
    ),
  };
}

export function askDelivery(
  deps: AppDeps,
  siteId: string,
  { version, note }: z.output<typeof outsideDeliveryRequest>,
  askedBy: string,
): ActionRow {
  const site = requireSite(deps, siteId);
  const program = requireDelivering(deps, siteId);
  if (!isOutsideVersion(program.versions, version)) {
    throw badRequest("validation_failed", "Some fields need attention.", {
      version: `Only versions like ${program.versions} are put online there`,
    });
  }
  return outsideDeliveriesOf(deps).begin(site, program, { kind: "deliver", version, note, askedBy });
}

export function askVersion(deps: AppDeps, siteId: string): ActionRow {
  return outsideDeliveriesOf(deps).askVersion(requireSite(deps, siteId), requireDelivering(deps, siteId));
}

/** Undoes the last one, with the site as it was before it to go by. */
export function askReturn(deps: AppDeps, siteId: string, deliveryId: string, askedBy: string): ActionRow {
  const site = requireSite(deps, siteId);
  const program = requireDelivering(deps, siteId);
  const row = findDelivery(deps.db, siteId, deliveryId);
  if (row === undefined) {
    throw notFound("No such delivery.");
  }
  if (row.previous === null || returnable(listDeliveries(deps.db, siteId, 50)) !== row.id) {
    throw conflict(
      "outside_no_way_back",
      "There is only a way back from the last version that was put online.",
    );
  }
  if (row.saved === null && usesSaved(program.steps.back ?? program.steps.deliver)) {
    throw conflict(
      "outside_nothing_saved",
      "Going back needs what was saved before that version, and nothing was. Put the version before online instead.",
    );
  }
  const pages = site.expectations.filter(({ kind }) => kind === "page").map(outsideExpectationKey);
  if (!pages.some((key) => row.held.includes(key))) {
    throw conflict(
      "outside_nothing_to_go_by",
      "No page that was as expected before that version is still expected of the site, so nothing would tell whether it is back. Put the version before online instead.",
    );
  }
  return outsideDeliveriesOf(deps).begin(site, program, {
    kind: "back",
    version: row.previous,
    previous: row.version,
    saved: row.saved,
    held: row.held,
    already: row.already,
    note: null,
    askedBy,
  });
}
