import { csvText } from "./csv";
import { readyPointName, readyReasonText } from "./ready-words";
import {
  compareSeries,
  type SeriesDetail,
  type SeriesDoing,
  type SeriesEffect,
  type SeriesFinding,
  type SeriesNoteCode,
  type SeriesOutcome,
  type SeriesPoint,
  type SeriesRow,
  type SeriesRowState,
} from "./series";
import type { PageProblem } from "./service-tabs/site-tests";

/**
 * What a series found, in words. It is here, and not in the dictionary of an app, because the web app, the command
 * line and what is exported for a ticket all say it the same way.
 */

export type SeriesLanguage = "en" | "fr";

/** How many points of a check hold, out of those that apply to the project. */
export interface SeriesTally {
  outcome: SeriesOutcome;
  held: number;
  of: number;
}

export const tallyOf = ({ outcome, counts }: Pick<SeriesFinding, "outcome" | "counts">): SeriesTally => ({
  outcome,
  held: counts.passed,
  of: counts.passed + counts.failed + counts.undone,
});

/** What one check came to in one project: before the change, and after it when there is one. */
export interface SeriesCell {
  before: SeriesTally | null;
  after: SeriesTally | null;
}

export function seriesCell(
  { before, after }: Pick<SeriesRow, "before" | "after">,
  check: string,
): SeriesCell {
  const tally = (round: SeriesFinding[] | null) => {
    const finding = round?.find((one) => one.check === check);
    return finding === undefined ? null : tallyOf(finding);
  };
  return { before: tally(before), after: tally(after) };
}

/** The checks of a series, in the order of its recipe. */
export const seriesChecks = ({ recipe }: Pick<SeriesDetail, "recipe">): string[] =>
  recipe.checks.map(({ name }) => String(name));

/** One point of a project that doesn't hold, or that nobody could look at, as the last round of checks left it. */
export interface SeriesFlaw {
  project: string;
  check: string;
  point: SeriesPoint;
  effect: SeriesEffect;
}

export function seriesFlaws({ rows }: Pick<SeriesDetail, "rows">): SeriesFlaw[] {
  return rows.flatMap((row) => {
    const effects = compareSeries(row);
    const last = row.after ?? row.before ?? [];
    return last.flatMap(({ check, points }) => {
      const seen = new Map<string, number>();
      return points.flatMap((point): SeriesFlaw[] => {
        const nth = seen.get(point.name) ?? 0;
        seen.set(point.name, nth + 1);
        if (point.outcome !== "failed" && point.outcome !== "undone") {
          return [];
        }
        const effect =
          effects.filter((one) => one.check === check && one.name === point.name)[nth]?.effect ?? null;
        return [{ project: row.project, check, point, effect }];
      });
    });
  });
}

/** A check of a project with more points that don't hold than a series describes, and how many more. */
export interface SeriesRest {
  project: string;
  check: string;
  count: number;
}

export const seriesRest = ({ rows }: Pick<SeriesDetail, "rows">): SeriesRest[] =>
  rows.flatMap(({ project, before, after }) =>
    (after ?? before ?? []).flatMap(({ check, counts, points }) => {
      const described = points.filter(({ outcome }) => outcome === "failed" || outcome === "undone").length;
      const count = counts.failed + counts.undone - described;
      return count > 0 ? [{ project, check, count }] : [];
    }),
  );

const NOTES: Record<SeriesLanguage, Record<SeriesNoteCode, (detail: string) => string>> = {
  en: {
    said: (detail) => detail,
    exit_code: (detail) => `it ended with the code ${detail}`,
    missing: (detail) => `only ${detail.replace("/", " of ")} points came`,
    gone: () => "it was said before the change, and not after it",
    cut: () => "a part of what it printed is missing",
    time_limit: (detail) => `it was still running after ${detail} min`,
    not_run: (detail) => (detail === "" ? "it did not run" : detail),
  },
  fr: {
    said: (detail) => detail,
    exit_code: (detail) => `il s'est terminé avec le code ${detail}`,
    missing: (detail) => `seulement ${detail.replace("/", " points sur ")}`,
    gone: () => "il était dit avant le changement, et plus après",
    cut: () => "une partie de ce qu'il a écrit manque",
    time_limit: (detail) => `il tournait encore après ${detail} min`,
    not_run: (detail) => (detail === "" ? "il n'a pas tourné" : detail),
  },
};

/** Says what is wrong with a page, in the words of whoever shows it. */
export type PageWords = (problem: PageProblem) => string;

/** What a point is called. A script's and a page's are as they came, and the panel's own are in both languages. */
export const pointName = (
  { name, ready = null }: Pick<SeriesPoint, "name"> & Partial<Pick<SeriesPoint, "ready">>,
  language: SeriesLanguage,
): string => (ready === null ? name : readyPointName(ready, language));

/** Why a point doesn't hold, doesn't apply, or could not be looked at. Null when its name says it all. */
export function whyOf(
  {
    note,
    problem,
    ready = null,
  }: Pick<SeriesPoint, "note" | "problem"> & Partial<Pick<SeriesPoint, "ready">>,
  language: SeriesLanguage,
  page: PageWords,
): string | null {
  if (problem !== null) {
    return page(problem);
  }
  const noted = note === null ? "" : NOTES[language][note.code](note.detail ?? "");
  const reason = ready === null || ready.reason === null ? "" : readyReasonText(ready.reason, language);
  return [reason, noted].filter((part) => part !== "").join(" ") || null;
}

type Counted = readonly [one: string, many: string];

interface Words {
  project: string;
  result: string;
  change: string;
  states: Record<SeriesRowState, string>;
  doings: Record<SeriesDoing, string>;
  counted: Record<SeriesRowState, Counted>;
  outcomes: Record<SeriesOutcome, string>;
  effects: Record<NonNullable<SeriesEffect>, string>;
  ticket: (ticket: string) => string;
  on: Record<SeriesDetail["on"], string>;
  flaws: string;
  /** Of the points of a check that are counted and not listed: those that don't hold, and any. */
  unlisted: { flaws: Counted; points: Counted };
  colon: string;
}

const WORDS: Record<SeriesLanguage, Words> = {
  en: {
    project: "Project",
    result: "Result",
    change: "What the change does",
    states: {
      waiting: "waiting",
      running: "being checked",
      passed: "passes",
      failed: "fails",
      skipped: "not concerned",
      undone: "could not be checked",
      stopped: "stopped",
    },
    doings: {
      room: "waiting for room",
      copy: "being copied",
      prepare: "getting ready",
      before: "being checked",
      change: "being changed",
      after: "being checked again",
      remove: "copy being removed",
    },
    counted: {
      waiting: ["is waiting", "are waiting"],
      running: ["is being checked", "are being checked"],
      passed: ["passes", "pass"],
      failed: ["fails", "fail"],
      skipped: ["is not concerned", "are not concerned"],
      undone: ["could not be checked", "could not be checked"],
      stopped: ["was not reached", "were not reached"],
    },
    outcomes: { passed: "holds", failed: "fails", skipped: "not concerned", undone: "not checked" },
    effects: { mended: "mended", broken: "broken by the change", still_failing: "still fails" },
    ticket: (ticket) => `ticket ${ticket}`,
    on: { copies: "checked on copies", services: "checked in place" },
    flaws: "What does not hold:",
    unlisted: {
      flaws: ["more does not hold", "more do not hold"],
      points: ["more point is not listed", "more points are not listed"],
    },
    colon: ": ",
  },
  fr: {
    project: "Projet",
    result: "Résultat",
    change: "Ce que fait le changement",
    states: {
      waiting: "en attente",
      running: "en cours",
      passed: "réussit",
      failed: "échoue",
      skipped: "non concerné",
      undone: "n'a pas pu être contrôlé",
      stopped: "arrêté",
    },
    doings: {
      room: "attend de la place",
      copy: "copie en cours",
      prepare: "mise en état",
      before: "contrôles en cours",
      change: "changement en cours",
      after: "contrôles après le changement",
      remove: "suppression de la copie",
    },
    counted: {
      waiting: ["est en attente", "sont en attente"],
      running: ["est en cours", "sont en cours"],
      passed: ["réussit", "réussissent"],
      failed: ["échoue", "échouent"],
      skipped: ["n'est pas concerné", "ne sont pas concernés"],
      undone: ["n'a pas pu être contrôlé", "n'ont pas pu être contrôlés"],
      stopped: ["n'a pas été atteint", "n'ont pas été atteints"],
    },
    outcomes: { passed: "tient", failed: "échoue", skipped: "non concerné", undone: "non contrôlé" },
    effects: { mended: "réparé", broken: "cassé par le changement", still_failing: "échoue encore" },
    ticket: (ticket) => `ticket ${ticket}`,
    on: { copies: "contrôlé sur des copies", services: "contrôlé sur place" },
    flaws: "Ce qui ne tient pas :",
    unlisted: {
      flaws: ["autre ne tient pas", "autres ne tiennent pas"],
      points: ["autre point n'est pas listé", "autres points ne sont pas listés"],
    },
    colon: " : ",
  },
};

export const seriesStateWord = (state: SeriesRowState, language: SeriesLanguage): string =>
  WORDS[language].states[state];

/** Where a project is at, or how it came out: that is said as soon as it is known, and so is a copy on its way out. */
export function seriesStanding(
  { state, doing }: Pick<SeriesRow, "state" | "doing">,
  language: SeriesLanguage,
): string {
  const { states, doings } = WORDS[language];
  if (doing === null) {
    return states[state];
  }
  return state === "running" ? doings[doing] : `${states[state]}, ${doings[doing]}`;
}

export const seriesOutcomeWord = (outcome: SeriesOutcome, language: SeriesLanguage): string =>
  WORDS[language].outcomes[outcome];

export const seriesEffectWord = (effect: NonNullable<SeriesEffect>, language: SeriesLanguage): string =>
  WORDS[language].effects[effect];

/** Those worth knowing of first come first. */
const COUNTED: readonly SeriesRowState[] = [
  "failed",
  "undone",
  "passed",
  "skipped",
  "running",
  "stopped",
  "waiting",
];

/** `11 projects: 2 fail, 9 pass.` */
export function seriesSummary({ counts }: Pick<SeriesDetail, "counts">, language: SeriesLanguage): string {
  const { counted, colon, project } = WORDS[language];
  const total = COUNTED.reduce((sum, state) => sum + counts[state], 0);
  const projects = `${total} ${project.toLowerCase()}${total === 1 ? "" : "s"}`;
  const said = COUNTED.filter((state) => counts[state] > 0).map((state) =>
    countText(counts[state], counted[state]),
  );
  return `${projects}${colon}${said.join(", ")}.`;
}

const countText = (count: number, [one, many]: Counted): string => `${count} ${count === 1 ? one : many}`;

/** `12 more do not hold`, for what `seriesRest` counts. */
export const seriesRestText = ({ count }: Pick<SeriesRest, "count">, language: SeriesLanguage): string =>
  countText(count, WORDS[language].unlisted.flaws);

const tallyText = (tally: SeriesTally | null, language: SeriesLanguage): string =>
  tally === null || tally.of === 0
    ? tally === null
      ? "–"
      : WORDS[language].outcomes[tally.outcome]
    : `${tally.held}/${tally.of}`;

/** `1/3 → 3/3`: how many points of a check hold, before the change and after it. What has none is said once. */
export function seriesCellText({ before, after }: SeriesCell, language: SeriesLanguage): string {
  const [was, is] = [tallyText(before, language), tallyText(after, language)];
  return after === null || (after.of === 0 && was === is) ? was : `${was} → ${is}`;
}

/** Text that a table of a ticket shows as it is, on one line. */
const plain = (text: string): string =>
  text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\\`*_[\]<>|]/g, "\\$&");

/** What a series found as Markdown, for a ticket or a message: the table, then what does not hold. */
export function seriesMarkdown(detail: SeriesDetail, language: SeriesLanguage, page: PageWords): string {
  const words = WORDS[language];
  const checks = seriesChecks(detail);
  const row = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
  const flaws = seriesFlaws(detail).map(({ project, check, point, effect }) => {
    const why = whyOf(point, language, page);
    const said = [
      ...(effect === null ? [] : [words.effects[effect]]),
      ...(why === null ? [] : [why]),
      ...(point.outcome === "undone" && why === null ? [words.outcomes.undone] : []),
    ].join(", ");
    const where = [
      `**${plain(project)}**`,
      plain(check),
      ...(point.name === check ? [] : [plain(pointName(point, language))]),
    ];
    return `- ${where.join(" · ")}${said === "" ? "" : `${words.colon}${plain(said)}`}`;
  });
  const errors = detail.rows.flatMap(({ project, error }) =>
    error === null ? [] : [`- **${plain(project)}**${words.colon}${plain(error)}`],
  );
  const rest = seriesRest(detail).map(
    (one) =>
      `- **${plain(one.project)}** · ${plain(one.check)}${words.colon}${seriesRestText(one, language)}`,
  );
  const wrong = [...errors, ...flaws, ...rest];
  return `${[
    [
      `**${plain(detail.name)}**`,
      ...(detail.ticket === null ? [] : [plain(words.ticket(detail.ticket))]),
      words.on[detail.on],
      `${(detail.finishedAt ?? detail.createdAt).slice(0, 16).replace("T", " ")} UTC`,
    ].join(" · "),
    "",
    row([words.project, words.result, ...checks.map(plain)]),
    row(["---", "---", ...checks.map(() => "---")]),
    ...detail.rows.map((one) =>
      row([
        plain(one.project),
        words.states[one.state],
        ...checks.map((check) => seriesCellText(seriesCell(one, check), language)),
      ]),
    ),
    "",
    seriesSummary(detail, language),
    ...(wrong.length === 0 ? [] : ["", words.flaws, "", ...wrong]),
  ].join("\n")}\n`;
}

/** The columns are the same in every language: a file is read by programs too. */
const CSV_COLUMNS = ["project", "result", "check", "point", "before", "after", "effect", "why"] as const;

/** Every point of every project, a line each, for a spreadsheet. What is said of a project as a whole comes first. */
export function seriesCsv(
  { rows }: Pick<SeriesDetail, "rows">,
  language: SeriesLanguage,
  page: PageWords,
): string {
  return csvText(
    CSV_COLUMNS,
    rows.flatMap((row) => {
      const points = compareSeries(row);
      const whole = (check: string, why: string) => [row.project, row.state, check, "", "", "", "", why];
      const last = row.after ?? row.before ?? [];
      const seen = new Map<string, number>();
      const described = points.map(({ check, name, ready, before, after, effect }) => {
        const key = JSON.stringify([check, name]);
        const nth = seen.get(key) ?? 0;
        seen.set(key, nth + 1);
        const point = last.find((one) => one.check === check)?.points.filter((one) => one.name === name)[nth];
        const why = point === undefined ? null : whyOf(point, language, page);
        const called = pointName({ name, ready }, language);
        return [row.project, row.state, check, called, before ?? "", after ?? "", effect ?? "", why ?? ""];
      });
      return [
        ...(row.error !== null || points.length === 0 ? [whole("", row.error ?? "")] : []),
        ...described,
        ...last.flatMap(({ check, omitted }) =>
          omitted === 0 ? [] : [whole(check, countText(omitted, WORDS[language].unlisted.points))],
        ),
      ];
    }),
  );
}
