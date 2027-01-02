import {
  foundPoints,
  MAX_SERIES_POINTS,
  type PageProblem,
  type ReadyOutcome,
  readyPointName,
  type SeriesFinding,
  type SeriesNoteCode,
  type SeriesOutcome,
  type SeriesPoint,
  seriesOutcomes,
  type TestRunDetail,
  testDevices,
  worstPoints,
} from "@opsifier/contract";

const MAX_NAME = 200;
const MAX_NOTE = 300;

/** With what comes before it on its line: a group of tests says its own points further in than the rest. */
const POINT = /^(\s*)(not )?ok(?=\s|$)(?:\s+\d+)?(?:\s+-(?=\s))?\s*(.*)$/;
/** A word on its own after the sign. In `#skip-content`, it is a part of a page. */
const DIRECTIVE = /(?:^|\s)#\s+(skip(?:ped)?|todo)(?=[\s:]|$):?\s*(.*)$/i;
const PLAN = /^1\.\.(\d+)\s*(?:#\s*(?:skip(?:ped)?(?=[\s:]|$):?)?\s*(.*))?$/i;
const BAIL_OUT = /^Bail out!\s*(.*)$/;

const short = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

export const point = (
  name: string,
  outcome: SeriesOutcome,
  code?: SeriesNoteCode,
  detail: string | null = null,
  problem: PageProblem | null = null,
): SeriesPoint => ({
  name: short(name, MAX_NAME),
  outcome,
  note: code === undefined ? null : { code, detail: detail === null ? null : short(detail, MAX_NOTE) },
  problem,
  ready: null,
});

/** What came of a script that a check ran. */
export interface Ran {
  output: string;
  exitCode: number;
  /** Its output was longer than what is kept, which is the end of it. */
  truncated: boolean;
}

const lastLine = (output: string): string => output.trimEnd().split("\n").at(-1)?.trim() ?? "";

/** What a script has said so far. */
export interface Said {
  points: SeriesPoint[];
  /** How many of them are its own, and not those of a group within. */
  own: number;
  /** How many of its own it announced. */
  announced: number | null;
  /** Why it announced none, when it says so. */
  reason: string | null;
  /** Why it gave up, when it did. */
  stopped: string | null;
}

export function pointsSaid(check: string, output: string): Said {
  const points: SeriesPoint[] = [];
  let own = 0;
  let announced: number | null = null;
  let reason: string | null = null;
  let stopped: string | null = null;
  for (const line of output.split("\n").map((text) => text.trimEnd())) {
    const plan = PLAN.exec(line);
    if (plan !== null) {
      announced = Number(plan[1]);
      reason = plan[2] || null;
      continue;
    }
    const bailedOut = BAIL_OUT.exec(line);
    if (bailedOut !== null) {
      stopped = bailedOut[1] ?? "";
      break;
    }
    const said = POINT.exec(line);
    if (said === null) {
      continue;
    }
    const [, before, not, rest = ""] = said;
    own += before === "" ? 1 : 0;
    const directive = DIRECTIVE.exec(rest);
    const name =
      (directive === null ? rest : rest.slice(0, directive.index)).trim() || `${check} ${points.length + 1}`;
    const plain = name.replaceAll("\\#", "#");
    points.push(
      directive === null
        ? point(plain, not === undefined ? "passed" : "failed")
        : // What is still to be made is no failure, nor anything that holds.
          point(plain, "skipped", "said", directive[2]?.trim() || directive[1] || null),
    );
  }
  return { points, own, announced, reason, stopped };
}

/**
 * What a script says it found, a line for each point, in the Test Anything Protocol. One that says nothing of the
 * kind is a point by itself, which holds when it ends without an error. Whatever is missing counts as not looked at.
 */
export function readPoints(check: string, { output, exitCode, truncated }: Ran): SeriesPoint[] {
  const { points, own, announced, reason, stopped } = pointsSaid(check, output);
  const ended = String(exitCode);
  if (points.length === 0 && announced === null && stopped === null) {
    const last = lastLine(output);
    if (exitCode !== 0) {
      return [point(check, "failed", "exit_code", last === "" ? ended : `${ended}: ${last}`)];
    }
    // What was lost may have said that something does not hold.
    return [truncated ? point(check, "undone", "cut") : point(check, "passed")];
  }
  if (truncated) {
    points.push(point(check, "undone", "cut"));
  }
  if (stopped !== null) {
    points.push(point(check, "undone", "not_run", stopped === "" ? null : stopped));
  } else if (announced !== null && announced > own && !truncated) {
    points.push(point(check, "undone", "missing", `${own}/${announced}`));
  } else if (announced === 0 && points.length === 0) {
    points.push(point(check, "skipped", "said", reason));
  }
  if (exitCode !== 0 && !points.some(({ outcome }) => outcome === "failed")) {
    points.push(point(check, "failed", "exit_code", ended));
  }
  return points;
}

/** What a check says itself, and not what the panel has to add when it was cut short. */
const isSaid = ({ note }: SeriesPoint): boolean => note === null || note.code === "said";

/**
 * What a check said before the change, and says nothing of after it. Whether that still holds is not known, and the
 * points that are left would look as good without them. One that was cut short says so already.
 */
export function goneSince(before: readonly SeriesPoint[], after: readonly SeriesPoint[]): SeriesPoint[] {
  if (!after.every(isSaid)) {
    return [];
  }
  const left = after.map(({ name }) => name);
  return before
    .filter((one) => isSaid(one) && one.outcome !== "skipped")
    .flatMap(({ name }) => {
      const index = left.indexOf(name);
      if (index === -1) {
        return [point(name, "undone", "gone")];
      }
      left.splice(index, 1);
      return [];
    });
}

/** What a real browser found, a point for each page, whichever of the two screens it was wrong on. */
export function pagePoints(paths: readonly string[], { tests }: Pick<TestRunDetail, "tests">): SeriesPoint[] {
  return paths.map((path) => {
    const seen = tests.filter(({ title }) => title === path);
    const wrong = seen.find(({ status }) => status === "failed");
    if (wrong !== undefined) {
      const problem = wrong.problems.find(({ level }) => level === "error") ?? wrong.problems[0] ?? null;
      return point(path, "failed", undefined, null, problem);
    }
    // A run that is out of time may have seen it on one of them only.
    const isSeen = testDevices.every((device) =>
      seen.some(({ project, status }) => project === device && status === "passed"),
    );
    return isSeen ? point(path, "passed") : point(path, "undone", "not_run");
  });
}

/** What holds and is worth a look holds: a series only tells what does from what doesn't. */
const OUTCOME: Record<ReadyOutcome, SeriesOutcome> = {
  passed: "passed",
  warned: "passed",
  failed: "failed",
  skipped: "skipped",
  undone: "undone",
};

/** What a check that is ready to use found, each of its points once, as the screen it is worst on says it. */
export function readyPoints(
  check: string,
  { tests, errors, notes }: Pick<TestRunDetail, "tests" | "errors" | "notes">,
): SeriesPoint[] {
  const points = worstPoints(foundPoints(tests)).map((found): SeriesPoint => {
    const { code, reason, page, outcome, seen, more } = found;
    const shown = [...seen, ...(more === 0 ? [] : [`+${more}`])].join(", ");
    const note = outcome === "passed" || shown === "" ? undefined : "said";
    return {
      ...point(readyPointName(found, "en"), OUTCOME[outcome], note, shown),
      ready: { code, reason, page },
    };
  });
  // One that stopped before its end did not look at all there is, and what it saw would look as good without the rest.
  const isCut = errors.length > 0 || notes.some(({ code }) => code === "out-of-time");
  return isCut
    ? [...points, point(check, "undone", "not_run", errors[0] ?? "Time ran out before the end.")]
    : points;
}

/** The worst of several outcomes. Nothing at all is as good as what could not be looked at. */
export function worstOf(outcomes: readonly SeriesOutcome[]): SeriesOutcome {
  for (const outcome of ["failed", "undone", "passed", "skipped"] as const) {
    if (outcomes.includes(outcome)) {
      return outcome;
    }
  }
  return "undone";
}

const doesNotPass = ({ outcome }: SeriesPoint): boolean => outcome !== "passed";

/**
 * What a check came to. When there are too many points to describe, those that don't hold come first, and those that
 * did not in `other`, the round before or after this one: what a change did can only be told with both.
 */
export function findingOf(
  check: string,
  points: readonly SeriesPoint[],
  seconds: number,
  other: readonly SeriesPoint[] = [],
): SeriesFinding {
  const outcomes = points.map(({ outcome }) => outcome);
  const counts = Object.fromEntries(
    seriesOutcomes.map((outcome) => [outcome, outcomes.filter((one) => one === outcome).length]),
  ) as SeriesFinding["counts"];
  const found = { check, outcome: worstOf(outcomes), counts, seconds };
  if (points.length <= MAX_SERIES_POINTS) {
    return { ...found, points: [...points], omitted: 0 };
  }
  const wanted = new Set(other.filter(doesNotPass).map(({ name }) => name));
  const rank = (one: SeriesPoint) => (doesNotPass(one) ? 0 : wanted.has(one.name) ? 1 : 2);
  const kept = new Set([...points].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_SERIES_POINTS));
  return {
    ...found,
    points: points.filter((one) => kept.has(one)),
    omitted: points.length - MAX_SERIES_POINTS,
  };
}
