import { setTimeout as sleep } from "node:timers/promises";
import {
  describeOutsideFinding,
  OUTSIDE_VERSION,
  type OutsideDeliveryReason,
  type OutsideDeliveryTrouble,
  type OutsideFinding,
  type OutsideLook,
  type OutsideStepName,
  usesSaved,
} from "@opsifier/contract";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import type { SiteRow } from "../outside-sites/repo";
import { outsideSitesOf } from "../outside-sites/service";
import { plainText } from "../service-runtime/logs";
import { type Done, type Exchange, type Job, NoNews, NotThere } from "./exchange";
import { changeDelivery, changeProgram, type DeliveryRow, type ProgramRow } from "./repo";

/** How long the step that says which version runs may take. */
const CURRENT_SECONDS = 60;
/** Between two looks at a site that was given another version. */
const LOOK_AGAIN_MS = 20_000;
/** How many looks in a row have to find it as it was: at first, it may still be the version before that answers. */
const GOOD_LOOKS = 2;
/** How many looks a site gets to be read whole before anything is done to it. */
const FIRST_LOOKS = 3;
/** What a step may hand over to the way back: a path, a name, a date. */
const SAVED = /^[A-Za-z0-9._/@:+-]{1,300}$/;

/** Why a delivery does not go on. */
interface Stop {
  reason: OutsideDeliveryReason;
  params?: DeliveryRow["params"];
}

/** It ends here, and nothing was changed. */
class Unchanged extends Error {
  constructor(readonly stop: Stop) {
    super(stop.reason);
  }
}

/** What a new version answers for. A certificate, or a name of the DNS, is not its doing. */
const answersFor = ({ kind }: Pick<OutsideFinding, "kind">): boolean =>
  kind !== "dns" && kind !== "certificate";
const isUnread = ({ state }: OutsideFinding): boolean => state === "unmeasured";

const lastLine = (output: string): string => output.trimEnd().split("\n").at(-1)?.trim() ?? "";

/** The step that says which version runs, and changes nothing. */
export const versionJob = (id: string): Job => ({
  id,
  step: "current",
  seconds: CURRENT_SECONDS,
  values: {},
});

/** What that step answered. Null when it is no version. */
export function versionIn({ exitCode, output }: Done): string | null {
  const version = lastLine(output);
  return exitCode === 0 && OUTSIDE_VERSION.test(version) ? version : null;
}

/** What a step said, line by line. It comes from somebody else's server, and goes to the terminal of whoever reads it. */
export const linesOf = ({ output }: Done): string[] =>
  output.trim() === "" ? [] : plainText(output).trimEnd().split("\n");

export interface Course {
  site: SiteRow;
  program: ProgramRow;
  row: DeliveryRow;
  exchange: Exchange;
  /** Whether one server asks with the key of this site, and no other. */
  isAlone(): boolean;
  /** Between two looks. A test has no time for it. */
  lookAgainMs?: number | undefined;
}

/**
 * One delivery, from the site as it is to the site as it is again. What was as expected before is what decides: a
 * version that costs any of it does not stay. Until `prepare` is handed over nothing has changed, and it can stop
 * anywhere. Until `deliver` is, no version has, but the site is read again before that is said. From there on it ends
 * one of two ways, with the new version or with the one before, and asking it to stop means going back.
 */
export class Delivery {
  private readonly site: SiteRow;
  private readonly program: ProgramRow;
  private readonly exchange: Exchange;
  private readonly isAlone: () => boolean;
  private readonly lookAgainMs: number;
  private row: DeliveryRow;
  private last: OutsideLook | null = null;

  constructor(
    private readonly deps: AppDeps,
    { site, program, row, exchange, isAlone, lookAgainMs = LOOK_AGAIN_MS }: Course,
    private readonly ctx: ActionContext,
  ) {
    this.site = site;
    this.program = program;
    this.row = row;
    this.exchange = exchange;
    this.isAlone = isAlone;
    this.lookAgainMs = lookAgainMs;
  }

  /** How it ended. Throws when the panel itself stops, and leaves it for the next start to say how. */
  async run(): Promise<DeliveryRow> {
    const sites = outsideSitesOf(this.deps);
    this.exchange.begin(this.site.id);
    try {
      if (this.row.kind === "deliver") {
        await this.deliver();
      } else {
        await this.undo();
      }
      this.note({ endedAt: new Date(this.deps.now()) });
      if (this.last !== null) {
        sites.keep(this.site, this.last, { trigger: "asked", askedBy: this.row.askedBy });
      }
      return this.row;
    } finally {
      this.exchange.end(this.site.id);
    }
  }

  private async deliver(): Promise<void> {
    try {
      await this.before();
    } catch (error) {
      await this.unchanged(error);
      return;
    }
    const { version } = this.row;
    this.ctx.phase("outside-deliver");
    const stop = await this.arrive("deliver", this.given(version, this.previous));
    if (stop === null) {
      this.ctx.commit();
      this.note({ status: "delivered" });
      return;
    }
    this.note({ reason: stop.reason, params: stop.params ?? {} });
    if (stop.reason === "not_there") {
      this.note({ status: "stopped" });
    } else if (stop.reason === "no_news") {
      // Nobody is there to go back either, and the version may be half in place.
      this.note({ status: "stuck" });
    } else {
      await this.goBack();
    }
  }

  /** The way back that somebody asked for, once they had seen what a version made of the site. */
  private async undo(): Promise<void> {
    const { version } = this.row;
    try {
      this.ctx.phase("outside-version");
      const found = await this.current(this.ctx.signal).catch((error: unknown) => {
        // A site that can't even say what it runs is one that needs the way back.
        if (error instanceof Unchanged) {
          return null;
        }
        throw error;
      });
      if (found !== null && found !== this.previous && found !== version) {
        throw new Unchanged({ reason: "moved_on", params: { found } });
      }
      this.ctx.signal.throwIfAborted();
    } catch (error) {
      await this.unchanged(error);
      return;
    }
    // Halfway back is nowhere to stop.
    this.ctx.commit();
    this.ctx.phase("outside-back");
    const stop = await this.arrive("back", this.given(version, this.previous));
    this.note(
      stop === null
        ? { status: "delivered" }
        : {
            status: stop.reason === "not_there" ? "stopped" : "stuck",
            reason: stop.reason,
            params: stop.params ?? {},
          },
    );
  }

  /** What has to be known, and done, before anything is changed. */
  private async before(): Promise<void> {
    this.ctx.phase("outside-before");
    this.log(`Reading https://${this.site.host} as it is now.`);
    let findings = await this.look(this.ctx.signal);
    for (let looks = 1; looks < FIRST_LOOKS && findings.filter(answersFor).some(isUnread); looks += 1) {
      this.log("Not all of it could be read. Trying again.");
      await sleep(this.lookAgainMs, undefined, { signal: this.ctx.signal });
      findings = await this.look(this.ctx.signal);
    }
    const its = findings.filter(answersFor);
    const held = its.filter(({ state }) => state === "held");
    this.note({
      held: held.map(({ key }) => key),
      already: findings.filter(({ state }) => state !== "held"),
    });
    if (!held.some(({ kind }) => kind === "page")) {
      throw new Unchanged({ reason: "nothing_to_go_by" });
    }
    const unread = its.filter(isUnread);
    if (unread.length > 0) {
      // Broken by the new version, it would only pass for what nobody knew.
      for (const finding of unread) {
        this.log(`Not read: ${finding.key}. ${describeOutsideFinding(finding, "en")}`);
      }
      throw new Unchanged({ reason: "not_read", params: { count: unread.length } });
    }
    this.log(
      `As expected now, of what a version can change: ${held.length} of ${its.length}. It has to be so afterwards.`,
    );

    this.ctx.phase("outside-version");
    const previous = await this.current(this.ctx.signal);
    this.note({ previous });
    if (previous === this.row.version) {
      throw new Unchanged({ reason: "same_version" });
    }
    if (this.program.steps.prepare !== null) {
      this.ctx.phase("outside-prepare");
      const values = this.given(this.row.version, previous);
      const { exitCode, output } = await this.step("prepare", values, this.ctx.signal);
      this.ctx.signal.throwIfAborted();
      if (exitCode !== 0) {
        throw new Unchanged({ reason: "prepare_failed", params: this.ended(exitCode) });
      }
      const saved = lastLine(output);
      this.note({ saved: SAVED.test(saved) ? saved : null });
      const { deliver, back } = this.program.steps;
      if (this.row.saved === null && (usesSaved(deliver) || usesSaved(back))) {
        // Better known now than on the way back.
        throw new Unchanged({ reason: "nothing_saved" });
      }
    }
    if (!this.isAlone()) {
      throw new Unchanged({ reason: "two_servers" });
    }
    this.ctx.signal.throwIfAborted();
  }

  /**
   * No version was put there. That nothing changed is said once the site was read again, when `prepare` was begun: one
   * that failed may have left the site closed, for the time of a copy that was never over.
   */
  private async unchanged(error: unknown): Promise<void> {
    this.assertPanelStays();
    const { reason, params } = this.whyNot(error);
    const prepared = this.row.steps.find(({ step }) => step === "prepare");
    const isTouched = prepared !== undefined && (prepared.exitCode !== null || error instanceof NoNews);
    const isWorse = isTouched && (await this.settled({ stays: false })) !== null;
    this.note({
      reason,
      params: params ?? {},
      ...(isWorse ? { status: "stuck", trouble: "left_worse" } : { status: "stopped" }),
    });
  }

  private whyNot(error: unknown): Stop {
    if (error instanceof Unchanged) {
      return error.stop;
    }
    if (error instanceof NotThere) {
      return { reason: "not_there" };
    }
    if (error instanceof NoNews) {
      return { reason: "no_news" };
    }
    if (this.ctx.signal.aborted) {
      return { reason: "cancelled" };
    }
    throw error;
  }

  /** Puts a version there, and has the site as it was with it. Null once it is, and that version still runs. */
  private async arrive(step: "deliver" | "back", values: Job["values"]): Promise<Stop | null> {
    const runs = async (): Promise<Stop | null> => {
      const found = await this.current();
      return found === values.version ? null : { reason: "other_version", params: { found } };
    };
    const put = async (): Promise<Stop | null> => {
      const { exitCode } = await this.step(step, values);
      return exitCode === 0 ? runs() : { reason: "deliver_failed", params: this.ended(exitCode) };
    };
    return (
      (await this.heard(step, put)) ??
      (await this.settled({ stays: true })) ??
      // Whatever else looks after the site there may have put another version back in the meantime.
      (await this.heard(step, runs)) ??
      (this.isGivenUp() ? { reason: "cancelled" } : null)
    );
  }

  /** What comes of asking the program there for something, its silence included. */
  private async heard(step: "deliver" | "back", ask: () => Promise<Stop | null>): Promise<Stop | null> {
    try {
      return await ask();
    } catch (error) {
      this.assertPanelStays();
      if (error instanceof Unchanged) {
        return error.stop;
      }
      if (error instanceof NotThere) {
        // Before the step was taken, nothing changed. After it, its server went away with the answer.
        return { reason: this.begun(step) ? "no_news" : "not_there" };
      }
      if (error instanceof NoNews) {
        return { reason: "no_news" };
      }
      throw error;
    }
  }

  /** The way there can be given up. The way back can't: it is what giving up comes to. */
  private isGivenUp(): boolean {
    return this.row.kind === "deliver" && this.row.reason === null && this.ctx.signal.aborted;
  }

  /**
   * Waits for the site to be as it was, for as long as it is given. Null once it is. When no version is there to
   * stay, there is nothing to give up either.
   */
  private async settled({ stays }: { stays: boolean }): Promise<Stop | null> {
    this.ctx.phase("outside-after");
    const until = this.deps.now() + this.program.settleMinutes * 60_000;
    const cancelled = () => stays && this.isGivenUp();
    for (let good = 0; ; ) {
      this.assertPanelStays();
      if (cancelled()) {
        return { reason: "cancelled" };
      }
      const findings = await this.look();
      const worse = findings.filter(({ key, state }) => state !== "held" && this.row.held.includes(key));
      this.note({ worse });
      good = worse.length === 0 ? good + 1 : 0;
      if (good === GOOD_LOOKS && !cancelled()) {
        this.log("The site is as it was before.");
        return null;
      }
      for (const finding of worse) {
        this.log(`Not as before: ${describeOutsideFinding(finding, "en")}`);
      }
      if (good === 0 && !cancelled() && this.deps.now() >= until) {
        return { reason: "worse" };
      }
      await sleep(cancelled() ? 0 : this.lookAgainMs);
    }
  }

  private async goBack(): Promise<void> {
    const { worse, version } = this.row;
    this.log(`${version} does not stay. Going back to ${this.previous}.`);
    if (!this.ctx.signal.aborted) {
      this.ctx.commit();
    }
    this.ctx.phase("outside-back");
    const stop = await this.arrive("back", this.given(this.previous, version));
    if (stop === null) {
      // What decided is what people want to read, and not that all is well again.
      this.note({ status: "undone", worse });
      return;
    }
    const trouble: Partial<Record<OutsideDeliveryReason, OutsideDeliveryTrouble>> = {
      deliver_failed: "back_failed",
      other_version: "back_other_version",
      version_unknown: "back_version_unknown",
      worse: "still_worse",
    };
    this.note({
      status: "stuck",
      trouble: trouble[stop.reason] ?? "back_no_news",
      params: {
        ...this.row.params,
        back: this.previous,
        ...(stop.params?.exitCode === undefined ? {} : { backExitCode: stop.params.exitCode }),
        ...(stop.params?.found === undefined ? {} : { backFound: stop.params.found }),
        minutes: this.program.stepMinutes,
      },
    });
  }

  /** What a step finds: the version to put there, the one it takes the place of, and what `prepare` saved. */
  private given(version: string, previous: string): Job["values"] {
    const { saved } = this.row;
    return { version, previous, ...(saved === null ? {} : { saved }) };
  }

  /** The version that runs there, as the program says. */
  private async current(signal?: AbortSignal): Promise<string> {
    const version = versionIn(await this.step("current", {}, signal));
    if (version === null) {
      throw new Unchanged({ reason: "version_unknown" });
    }
    this.log(`${version} runs there.`);
    changeProgram(this.deps.db, this.site.id, { version, versionAt: new Date(this.deps.now()) });
    return version;
  }

  private async step(step: OutsideStepName, values: Job["values"], signal?: AbortSignal): Promise<Done> {
    const at = new Date(this.deps.now()).toISOString();
    const number = this.row.steps.length;
    this.note({ steps: [...this.row.steps, { step, at, endedAt: null, exitCode: null }] });
    this.log(`Asking for "${step}"${values.version === undefined ? "" : ` with ${values.version}`}.`);
    if (this.exchange.isBusy(this.site.id)) {
      this.log(this.exchange.asking(this.site.id));
    }
    const id = `${this.row.id}-${number}`;
    const job =
      step === "current" ? versionJob(id) : { id, step, seconds: this.program.stepMinutes * 60, values };
    const done = await this.exchange.have(this.site.id, job, signal);
    for (const line of linesOf(done)) {
      this.ctx.log(`  ${line}`);
    }
    this.note({
      steps: this.row.steps.map((one, index) =>
        index === number
          ? { ...one, endedAt: new Date(this.deps.now()).toISOString(), exitCode: done.exitCode }
          : one,
      ),
    });
    return done;
  }

  private async look(signal: AbortSignal = new AbortController().signal): Promise<OutsideFinding[]> {
    this.last = await outsideSitesOf(this.deps).look(this.site, signal);
    return this.last.findings;
  }

  /** Whether a step was over, and not only asked for. */
  private readonly begun = (step: OutsideStepName): boolean =>
    this.row.steps.some((one) => one.step === step && one.exitCode !== null);

  private get previous(): string {
    if (this.row.previous === null) {
      throw new Error("Nobody knows which version ran before.");
    }
    return this.row.previous;
  }

  private readonly ended = (exitCode: number): DeliveryRow["params"] => ({
    exitCode,
    minutes: this.program.stepMinutes,
  });

  /** When the panel stops, it is for its next start to say how this ended: nobody knows it here. */
  private assertPanelStays(): void {
    if (this.deps.actions.isStopping()) {
      throw new Error("The panel is stopping.");
    }
  }

  private log(line: string): void {
    this.ctx.log(line);
  }

  private note(changes: Partial<Omit<DeliveryRow, "id" | "siteId">>): void {
    this.row = { ...this.row, ...changes };
    changeDelivery(this.deps.db, this.row.id, changes);
  }
}
