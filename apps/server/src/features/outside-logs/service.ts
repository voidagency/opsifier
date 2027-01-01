import {
  describeOutsideLogCount,
  OUTSIDE_OUT_OF_TIME,
  type OutsideLogCount,
  type OutsideLogCountList,
  type OutsideLogNumbers,
  type OutsideLogReason,
  outsideLogDoubts,
  type outsideLogRequest,
} from "@opsifier/contract";
import type { z } from "zod";
import type { ActionContext, ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { isDatabaseFailure } from "../../core/db";
import { badRequest, conflict } from "../../core/errors";
import { findAction } from "../actions/repo";
import { type Done, NoNews, NotThere } from "../outside-deliveries/exchange";
import { wasInterrupted } from "../outside-deliveries/program";
import { laneOf, outsideDeliveriesOf, programStateOf, requireProgram } from "../outside-deliveries/service";
import { outsideSitesOf, requireSite } from "../outside-sites/service";
import { plainText } from "../service-runtime/logs";
import { type Asked, countJob, readCounted } from "./counter";
import { addCount, type CountRow, changeCount, listCounts, runningCounts } from "./repo";

/** How many lines of what went wrong over there are worth reading. */
const MOST_REST = 20;

/** Nothing was counted, for this reason. */
class NotCounted extends Error {
  constructor(
    readonly reason: OutsideLogReason,
    readonly params: CountRow["params"] = {},
  ) {
    super(reason);
  }
}

const toCount = ({ siteId: _, asked, at, endedAt, ...row }: CountRow): OutsideLogCount => ({
  ...row,
  ...asked,
  at: at.toISOString(),
  endedAt: endedAt?.toISOString() ?? null,
});

/** The numbers in what came back, or why there are none: a small one is never given for a true one. */
function numbersOf(
  done: Done,
  asked: Asked,
  minutes: number,
  log: (line: string) => void,
): OutsideLogNumbers {
  const { exitCode, output } = done;
  const { isWhole, numbers, lines, read, named, rest } = readCounted(output, asked);
  // What the log command says of its errors never leaves that server. This is what the program itself has to say, which
  // is only that it was ended when its time was up.
  for (const line of exitCode === OUTSIDE_OUT_OF_TIME ? [] : rest.slice(0, MOST_REST)) {
    log(`  ${plainText(line)}`);
  }
  if (exitCode !== 0) {
    throw wasInterrupted(done)
      ? new NotCounted("interrupted")
      : new NotCounted("command_failed", { exitCode, minutes });
  }
  if (!isWhole) {
    throw new NotCounted("cut");
  }
  if (read === 0) {
    throw lines === 0 ? new NotCounted("nothing") : new NotCounted("not_a_log", { lines });
  }
  if (numbers === null) {
    throw new NotCounted("cut");
  }
  if (named === 0 && numbers.days.some(({ seen }) => seen > 0)) {
    throw new NotCounted("no_agent");
  }
  return numbers;
}

/** Why there are no numbers. Throws what is no reason of its own. */
function whyNot(error: unknown, signal: AbortSignal): Pick<CountRow, "reason" | "params"> {
  if (error instanceof NotCounted) {
    return { reason: error.reason, params: error.params };
  }
  if (error instanceof NotThere || error instanceof NoNews) {
    return { reason: error instanceof NotThere ? "not_there" : "no_news", params: {} };
  }
  if (signal.aborted) {
    return { reason: "cancelled", params: {} };
  }
  throw error;
}

/** Has the program on the server of a site count what its log says, which changes nothing there. */
async function count(
  deps: AppDeps,
  { siteId, asked }: CountRow,
  minutes: number,
  ctx: ActionContext,
): Promise<Partial<CountRow>> {
  const { exchange } = outsideDeliveriesOf(deps);
  exchange.begin(siteId);
  try {
    ctx.log(exchange.asking(siteId));
    const done = await exchange.have(siteId, countJob(ctx.id, asked, minutes * 60), ctx.signal);
    return { status: "counted", numbers: numbersOf(done, asked, minutes, ctx.log) };
  } catch (error) {
    // When the panel stops, nobody stopped this one: its next start says so.
    if (deps.actions.isStopping()) {
      throw error;
    }
    return { status: "failed", ...whyNot(error, ctx.signal) };
  } finally {
    exchange.end(siteId);
  }
}

export function askCount(
  deps: AppDeps,
  siteId: string,
  { note, ...asked }: z.output<typeof outsideLogRequest>,
  askedBy: string,
): ActionRow {
  const site = requireSite(deps, siteId);
  const program = requireProgram(deps, siteId);
  const sites = outsideSitesOf(deps);
  if (Date.parse(asked.from) >= deps.now()) {
    throw badRequest("validation_failed", "Some fields need attention.", { from: "This is yet to come" });
  }
  if (program.steps.logs === null) {
    throw conflict(
      "outside_counts_nothing",
      "The program of this site has no step that prints its access log. Write one first, and put the program there again.",
    );
  }
  outsideDeliveriesOf(deps).assertReady(site, program, { onlyLooks: true });
  const action = deps.actions.enqueue({
    type: "outside.count",
    title: `Count what the log of ${site.name} says`,
    lane: laneOf(site),
    run: async (ctx) => {
      try {
        const found = await count(deps, row, program.stepMinutes, ctx);
        const ended = { ...found, endedAt: new Date(deps.now()) };
        changeCount(deps.db, row.id, ended);
        const told = toCount({ ...row, ...ended });
        const sentence = describeOutsideLogCount(told, "en");
        if (told.status === "failed") {
          throw new Error(sentence);
        }
        for (const line of [sentence, ...outsideLogDoubts(told, "en")]) {
          ctx.log(line);
        }
      } finally {
        sites.release(site.id);
      }
    },
  });
  const row: CountRow = {
    id: action.id,
    siteId: site.id,
    status: "running",
    reason: null,
    params: {},
    asked,
    note,
    askedBy,
    at: new Date(deps.now()),
    endedAt: null,
    numbers: null,
  };
  // The Action can only start on a later turn, so nothing runs before this is known.
  addCount(deps.db, row);
  sites.hold(site.id, action.id, { onlyLooks: true });
  return action;
}

/**
 * Those whose Action is over without a word of how they ended: one cancelled before its turn came, or that a mistake
 * of the panel's own, such as a full disk, left in the middle.
 */
function concludeForgotten({ db, actions }: AppDeps, siteId: string): void {
  for (const row of runningCounts(db).filter((one) => one.siteId === siteId)) {
    const found = findAction(db, row.id);
    const action = found === undefined ? undefined : actions.current(found);
    if (action?.status !== "queued" && action?.status !== "running") {
      const reason = action?.status === "cancelled" ? "cancelled" : "panel_stopped";
      changeCount(db, row.id, { status: "failed", reason, endedAt: action?.finishedAt ?? row.at });
    }
  }
}

/** What the panel left in the middle when it stopped. */
export function concludeInterrupted({ db, now }: Pick<AppDeps, "db" | "now">): void {
  for (const { id } of runningCounts(db)) {
    changeCount(db, id, { status: "failed", reason: "panel_stopped", endedAt: new Date(now()) });
  }
}

export function countsOf(deps: AppDeps, siteId: string, limit: number): OutsideLogCountList {
  requireSite(deps, siteId);
  try {
    concludeForgotten(deps, siteId);
  } catch (error) {
    // They can be read all the same while nothing can be written.
    if (!isDatabaseFailure(error)) {
      throw error;
    }
  }
  return { program: programStateOf(deps, siteId), counts: listCounts(deps.db, siteId, limit).map(toCount) };
}
