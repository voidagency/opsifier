import {
  KEPT_SERIES,
  type Series,
  type SeriesDetail,
  type SeriesList,
  type SeriesRecipe,
  type SeriesRowState,
  seriesRowStates,
} from "@opsifier/contract";
import { nanoid } from "nanoid";
import { type ActionRow, wasShutDown } from "../../core/actions";
import { type Principal, reachOfToken } from "../../core/auth";
import type { ApiApp, AppDeps } from "../../core/context";
import { conflict, forbidden, notFound } from "../../core/errors";
import { isPermitted } from "../access/guard";
import { accessOf, findUser } from "../access/rules";
import { findToken } from "../approvals/repo";
import { type CameFrom, callsAs } from "../requests/self";
import { sendAway } from "./copy";
import { assertRecipeHolds } from "./recipe";
import {
  addSeries,
  changeRow,
  changeSeries,
  copiesOf,
  dropSeries,
  findSeries,
  forgetSeries,
  listSeries,
  rowsOf,
  type SeriesRecord,
  seriesAtWork,
  servicesIn,
  statesOf,
} from "./repo";
import { goThrough, toDo } from "./run";
import type { Work } from "./work";

export const SERIES_ACTION_TYPE = "series.run";
/** One at a time: two of them would each have a copy on a server that has room for one. */
const LANE = "series";

const isAtWork = ({ state }: Pick<SeriesRecord, "state">): boolean =>
  state === "waiting" || state === "running";

/** Whoever asks, as a series remembers them. */
const nameOf = (principal: Principal): string =>
  principal.kind === "token" ? principal.tokenName : principal.user.email;

function toSeries(record: SeriesRecord, states: readonly SeriesRowState[]): Series {
  const { recipe } = record;
  const counts = Object.fromEntries(
    seriesRowStates.map((state) => [state, states.filter((one) => one === state).length]),
  ) as Series["counts"];
  return {
    id: record.id,
    name: recipe.name,
    ticket: recipe.ticket ?? null,
    on: recipe.on,
    state: record.state,
    askedBy: record.askedBy,
    createdAt: record.createdAt.toISOString(),
    finishedAt: record.finishedAt?.toISOString() ?? null,
    actionId: record.actionId,
    counts,
  };
}

export function readAll(deps: AppDeps): SeriesList {
  const states = statesOf(deps.db);
  return { series: listSeries(deps.db).map((record) => toSeries(record, states.get(record.id) ?? [])) };
}

function requireSeries(deps: AppDeps, id: string): SeriesRecord {
  const record = findSeries(deps.db, id);
  if (record === undefined) {
    throw notFound("This series does not exist.");
  }
  return record;
}

export function readSeries(deps: AppDeps, id: string): SeriesDetail {
  const record = requireSeries(deps, id);
  const rows = rowsOf(deps.db, id);
  const copies = copiesOf(deps.db, id);
  return {
    ...toSeries(
      record,
      rows.map(({ state }) => state),
    ),
    recipe: record.recipe,
    rows: rows.map((row) => ({
      project: row.projectName,
      state: row.state,
      doing: row.doing,
      copy: copies.get(row.position) ?? null,
      before: row.before,
      after: row.after,
      error: row.error,
      startedAt: row.startedAt?.toISOString() ?? null,
      finishedAt: row.finishedAt?.toISOString() ?? null,
    })),
  };
}

/** Whoever asked for a series, as they are now. Undefined once their account or their key is gone. */
function asNow(deps: AppDeps, principal: Principal): Principal | undefined {
  const user = findUser(deps.db, principal.user.id);
  if (user === undefined || user.deactivatedAt !== null) {
    return undefined;
  }
  if (principal.kind === "session") {
    return { ...principal, user };
  }
  const token = findToken(deps.db, principal.tokenId);
  return token === undefined || (token.expiresAt !== null && token.expiresAt.getTime() <= deps.now())
    ? undefined
    : { ...principal, user, level: token.level, ...reachOfToken(deps.db, token, deps.now()) };
}

/**
 * Who the calls of a series are made for: whoever asked for it, as long as they could ask for one. Closing a page or
 * signing out changes nothing to that. Losing the account or the key does, and so does being an administrator no more.
 */
function whoFor(deps: AppDeps, asked: Principal, askedBy: string): Principal {
  const now = asNow(deps, asked);
  if (now === undefined || !isPermitted(accessOf(deps.db, now), "POST", "/api/v1/series")) {
    throw forbidden("forbidden", "Whoever asked for this series can no longer do it.");
  }
  return now.kind === "session" ? { ...now, askedBy } : now;
}

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** Ends a series that went through all its projects, and says what is wrong with it, if anything is. */
function closeAtEnd(deps: AppDeps, id: string): string | null {
  const states = rowsOf(deps.db, id).map(({ state }) => state);
  const count = (state: SeriesRowState) => states.filter((one) => one === state).length;
  const isGood = count("passed") > 0 && count("passed") + count("skipped") === states.length;
  changeSeries(deps.db, id, { state: isGood ? "passed" : "failed", finishedAt: new Date(deps.now()) });
  if (isGood) {
    return null;
  }
  const [failed, undone] = [count("failed"), count("undone")];
  const said = [
    ...(failed === 0 ? [] : [`${plural(failed, "project fails", "projects fail")}`]),
    ...(undone === 0 ? [] : [`${plural(undone, "project", "projects")} could not be checked`]),
  ];
  return said.length === 0
    ? "None of it applies to these projects."
    : `Of ${states.length}: ${said.join(", ")}.`;
}

/**
 * Ends a series that somebody stopped, or that the panel could not go on with. What it had not looked at can be asked
 * for again, and the copy it was at goes by itself. One that is kept from an earlier time, for a project it never came
 * back to, stays its day.
 */
function closeEarly(
  deps: AppDeps,
  id: string,
  state: "stopped" | "interrupted",
  error: string | null = null,
): void {
  const finishedAt = new Date(deps.now());
  let isLeft = false;
  for (const row of rowsOf(deps.db, id)) {
    if (row.state === "running") {
      changeRow(deps.db, row, { state: "stopped", doing: null, error, finishedAt });
      sendAway(deps, row);
    } else if (row.state === "waiting") {
      changeRow(deps.db, row, { state: "stopped" });
    } else {
      // Its result is known, and its copy on the way out already.
      changeRow(deps.db, row, { doing: null });
      continue;
    }
    isLeft = true;
  }
  if (isLeft) {
    changeSeries(deps.db, id, { state, finishedAt });
  } else {
    closeAtEnd(deps, id);
  }
}

/** Whoever asks for a series, and from where: its calls are theirs. */
export interface Asker {
  app: ApiApp;
  from: CameFrom;
  principal: Principal;
}

function start(
  deps: AppDeps,
  record: Pick<SeriesRecord, "id" | "recipe">,
  { app, from, principal }: Asker,
): void {
  const { id, recipe } = record;
  const action = deps.actions.enqueue({
    type: SERIES_ACTION_TYPE,
    title: `Run the series ${recipe.name}`,
    actorEmail: principal.kind === "session" ? principal.user.email : undefined,
    lane: LANE,
    run: async ({ signal, log }) => {
      changeSeries(deps.db, id, { state: "running" });
      const who = () => whoFor(deps, principal, `series ${recipe.name}`);
      const call = callsAs(app, from, who);
      const work: Work = { call, signal, log, starting: new Set(), unseen: new Set() };
      try {
        await goThrough(deps, work, id, recipe);
      } catch (error) {
        const why = signal.aborted || !(error instanceof Error) ? null : error.message;
        closeEarly(deps, id, wasShutDown(signal) ? "interrupted" : "stopped", why);
        throw error;
      }
      const wrong = closeAtEnd(deps, id);
      if (wrong !== null) {
        throw new Error(wrong);
      }
    },
  });
  changeSeries(deps.db, id, { state: "waiting", actionId: action.id, finishedAt: null });
}

/** Runs the same checks on several projects, one after the other. Whatever could not be followed is said at once. */
export function createSeries(deps: AppDeps, recipe: SeriesRecipe, asker: Asker): SeriesDetail {
  assertRecipeHolds(recipe, (project) => servicesIn(deps.db, project));
  deps.actions.assertCanEnqueue({ type: SERIES_ACTION_TYPE, lane: LANE });
  const id = nanoid();
  addSeries(deps.db, { id, recipe, askedBy: nameOf(asker.principal), createdAt: new Date(deps.now()) });
  try {
    start(deps, { id, recipe }, asker);
  } catch (error) {
    dropSeries(deps.db, id);
    throw error;
  }
  forgetSeries(deps.db, KEPT_SERIES);
  return readSeries(deps, id);
}

/** Stops a series where it is. What it found is kept, and the copy it was at goes. */
export function stopSeries(deps: AppDeps, id: string): SeriesDetail {
  const record = requireSeries(deps, id);
  if (!isAtWork(record) || record.actionId === null) {
    throw conflict("series_over", "This series is over.");
  }
  deps.actions.cancel(record.actionId);
  return readSeries(deps, id);
}

/**
 * Goes on with the projects a series never got to the end of, and with those it could tell nothing of. One that is gone
 * by now, or that lacks something since, says so when its turn comes, and keeps none of the others from theirs.
 */
export function resumeSeries(deps: AppDeps, id: string, asker: Asker): SeriesDetail {
  const record = requireSeries(deps, id);
  if (isAtWork(record)) {
    throw conflict("series_running", "This series is not over.");
  }
  const left = rowsOf(deps.db, id).filter(toDo);
  if (left.length === 0) {
    throw conflict("series_complete", "This series has nothing left to look at.");
  }
  start(deps, record, asker);
  changeSeries(deps.db, id, { askedBy: nameOf(asker.principal) });
  for (const row of left) {
    changeRow(deps.db, row, { state: "waiting" });
  }
  return readSeries(deps, id);
}

export function deleteSeries(deps: AppDeps, id: string): void {
  if (isAtWork(requireSeries(deps, id))) {
    throw conflict("series_running", "This series is not over.");
  }
  dropSeries(deps.db, id);
}

/**
 * Keeps up with what ends a series from outside: a panel that stopped in the middle of it, and somebody who took it off
 * the queue before it began.
 */
export function followSeries(deps: AppDeps): () => void {
  for (const { id } of seriesAtWork(deps.db)) {
    closeEarly(deps, id, "interrupted");
  }
  return deps.actions.onFinished(({ id, type, status }: ActionRow) => {
    const record =
      type === SERIES_ACTION_TYPE ? seriesAtWork(deps.db).find(({ actionId }) => actionId === id) : undefined;
    if (record !== undefined) {
      closeEarly(deps, record.id, status === "cancelled" ? "stopped" : "interrupted");
    }
  });
}
