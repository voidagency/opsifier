import type {
  SeriesDoing,
  SeriesFinding,
  SeriesPoint,
  SeriesProject,
  SeriesRecipe,
  SeriesRowState,
} from "@opsifier/contract";
import { tallyOf } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { AppError } from "../../core/errors";
import { keepCopy, makeCopy, removeCopy } from "./copy";
import { findingOf, goneSince, worstOf } from "./points";
import { type Check, planFor, problemsIn, type Step, startedBy } from "./recipe";
import { changeRow, type RowRecord, rowsOf, servicesIn } from "./repo";
import { assertScriptsThere, doStep, type Made, makeCheck, readProject, Undone, type Work } from "./work";

/** What is done with the project of one row. */
interface Turn {
  deps: AppDeps;
  work: Work;
  recipe: SeriesRecipe;
  row: RowRecord;
  project: SeriesProject;
}

const doing = ({ deps, row }: Turn, what: SeriesDoing | null): void =>
  changeRow(deps.db, row, { doing: what });

/** One after the other. What one of them can't do leaves the others with nothing to do it to. */
async function doSteps(work: Work, copy: string, steps: Step[]): Promise<void> {
  for (const step of steps) {
    await doStep(work, copy, step);
  }
}

interface Round {
  state: SeriesRowState;
  /** All that each check said, in their order. */
  made: Made[];
}

/**
 * One round of checks. What each finds is kept as soon as it is known. In the second one, `first` is what they said
 * before the change: what they say nothing of any more counts as not looked at.
 */
async function round(turn: Turn, target: string, checks: Check[], first?: Made[]): Promise<Round> {
  const { deps, work, row } = turn;
  doing(turn, first === undefined ? "before" : "after");
  const found: SeriesFinding[] = [];
  const made: Made[] = [];
  const describe = (index: number, { points, seconds }: Made, other?: SeriesPoint[]) =>
    findingOf(checks[index]?.name ?? "", points, seconds, other);
  for (const [index, check] of checks.entries()) {
    const one = await makeCheck(work, target, check);
    const before = first?.[index]?.points ?? [];
    one.points.push(...goneSince(before, one.points));
    const finding = describe(index, one, before);
    const { held, of } = tallyOf(finding);
    work.log(`${check.name}: ${finding.outcome}${of > 1 ? ` (${held} of ${of} hold)` : ""}`);
    found.push(finding);
    made.push(one);
    changeRow(
      deps.db,
      row,
      first === undefined
        ? { before: found }
        : { after: found, before: first.map((was, at) => describe(at, was, made[at]?.points)) },
    );
  }
  return { state: worstOf(found.map(({ outcome }) => outcome)), made };
}

async function onItself(turn: Turn): Promise<SeriesRowState> {
  const { recipe, project } = turn;
  return (await round(turn, project.project, planFor(recipe, project, project.project).checks)).state;
}

async function onCopy(turn: Turn): Promise<SeriesRowState> {
  const { deps, work, recipe, row, project } = turn;
  doing(turn, "room");
  const source = await readProject(work, project.project);
  // With steps to get it ready, nothing starts in the copy but what they say.
  const started = {
    named: startedBy(planFor(recipe, project, project.project)),
    running: recipe.prepare.length === 0,
  };
  const copy = await makeCopy(deps, work, row, source, started, () => doing(turn, "copy"));
  const { prepare, checks, change } = planFor(recipe, project, copy);
  if (prepare.length > 0) {
    doing(turn, "prepare");
    await doSteps(work, copy, prepare);
  }
  const before = await round(turn, copy, checks);
  if (change.length === 0) {
    return before.state;
  }
  doing(turn, "change");
  await doSteps(work, copy, change);
  return (await round(turn, copy, checks, before.made)).state;
}

/**
 * Looks at the recipe again for a project whose turn has come: a while can have passed since the series was asked for,
 * or since it was stopped. What is wrong in one is for its row to say, and none of the others.
 */
async function assertStillHolds({ deps, work, recipe, project: entry }: Turn): Promise<void> {
  const { project } = entry;
  const wrong = problemsIn(recipe, entry, servicesIn(deps.db, project)).map(({ message }) => message);
  if (wrong.length > 0) {
    throw new Undone(`${[...new Set(wrong)].join(". ")}.`);
  }
  await assertScriptsThere(work, project, planFor(recipe, entry, project).checks);
}

/** The row as it is by now, with the copy it was given. */
const asItIs = (deps: AppDeps, row: RowRecord): RowRecord =>
  rowsOf(deps.db, row.seriesId)[row.position] ?? row;

/** What became of the copy of a project whose turn is over, when that is worth saying. */
async function settleCopy(turn: Turn, state: SeriesRowState): Promise<string | null> {
  const { deps, work, recipe, row } = turn;
  const known = asItIs(deps, row);
  if (recipe.keepFailed && state !== "passed" && state !== "skipped" && keepCopy(deps, known)) {
    work.log(`${known.copyName} stays for a day`);
    return null;
  }
  doing(turn, "remove");
  const inTheWay = await removeCopy(deps, work, known);
  return inTheWay === null ? null : `${known.copyName} could not be removed yet: ${inTheWay}`;
}

/** Takes the project of one row from its beginning to its end, and says how it came out. */
async function takeTurn(turn: Turn): Promise<void> {
  const { deps, work, recipe, row } = turn;
  const { db } = deps;
  changeRow(db, row, {
    state: "running",
    doing: null,
    copyName: null,
    copySince: null,
    copyUntil: null,
    before: null,
    after: null,
    error: null,
    startedAt: new Date(deps.now()),
    finishedAt: null,
  });
  let state: SeriesRowState;
  let error: string | null = null;
  try {
    await assertStillHolds(turn);
    state = recipe.on === "copies" ? await onCopy(turn) : await onItself(turn);
  } catch (caught) {
    // Stopped, or asked for by somebody who may no longer ask for it: there is no going on.
    if (work.signal.aborted || caught instanceof AppError) {
      throw caught;
    }
    if (!(caught instanceof Undone)) {
      deps.logger.error({ err: caught, project: row.projectName }, "A series could not go on with a project");
    }
    state = "undone";
    error = caught instanceof Undone ? caught.message : "Something went wrong on the server.";
    work.log(error);
  }
  // Before its copy goes, which can take a while: whatever happens meanwhile, what was found is kept.
  changeRow(db, row, { state, doing: null, error, finishedAt: new Date(deps.now()) });
  if (recipe.on === "copies") {
    const left = await settleCopy(turn, state);
    changeRow(db, row, {
      doing: null,
      error: [error, left].filter((said) => said !== null).join(" ") || null,
    });
  }
}

/** The rows a series still has to look at: those it never got to the end of, and those it could tell nothing of. */
export const toDo = ({ state }: Pick<RowRecord, "state">): boolean =>
  state === "waiting" || state === "stopped" || state === "undone";

/**
 * Goes through the projects of a series, one at a time. What goes wrong with one is for its row to say, and the next
 * one gets its turn. Only somebody who stops the series, or who may no longer ask for any of this, ends it before.
 */
export async function goThrough(
  deps: AppDeps,
  work: Work,
  seriesId: string,
  recipe: SeriesRecipe,
): Promise<void> {
  const rows = rowsOf(deps.db, seriesId);
  for (const row of rows.filter(toDo)) {
    const project = recipe.projects[row.position];
    if (project === undefined) {
      continue;
    }
    work.log(`${row.position + 1}/${rows.length} ${row.projectName}`);
    await takeTurn({ deps, work, recipe, row, project });
  }
}
