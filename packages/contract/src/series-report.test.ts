import { describe, expect, it } from "vitest";
import type { SeriesDetail, SeriesFinding, SeriesOutcome, SeriesPoint, SeriesRow } from "./series";
import {
  type PageWords,
  pointName,
  seriesCell,
  seriesCellText,
  seriesCsv,
  seriesFlaws,
  seriesMarkdown,
  seriesRest,
  seriesStanding,
  seriesSummary,
  whyOf,
} from "./series-report";
import type { PageProblem } from "./service-tabs/site-tests";

type Note = SeriesPoint["note"];

const point = (name: string, outcome: SeriesOutcome, note: Note = null): SeriesPoint => ({
  name,
  outcome,
  note,
  problem: null,
  ready: null,
});

function finding(check: string, points: SeriesPoint[]): SeriesFinding {
  const count = (outcome: SeriesOutcome) => points.filter((one) => one.outcome === outcome).length;
  const counts = {
    passed: count("passed"),
    failed: count("failed"),
    skipped: count("skipped"),
    undone: count("undone"),
  };
  const outcome = (["failed", "undone", "passed", "skipped"] as const).find((one) => counts[one] > 0);
  return { check, outcome: outcome ?? "undone", counts, points, omitted: 0, seconds: 1 };
}

const row = (project: string, part: Partial<SeriesRow>): SeriesRow => ({
  project,
  state: "passed",
  doing: null,
  copy: null,
  before: null,
  after: null,
  error: null,
  startedAt: null,
  finishedAt: null,
  ...part,
});

const ROWS = [
  row("shop", {
    before: [finding("Form", [point("opens", "passed"), point("sends", "failed")])],
    after: [finding("Form", [point("opens", "passed"), point("sends", "passed")])],
  }),
  row("blog", {
    state: "failed",
    before: [finding("Form", [point("opens", "passed"), point("sends", "failed")])],
    after: [
      finding("Form", [
        point("opens", "failed", { code: "exit_code", detail: "3: a | b" }),
        point("sends", "failed"),
        point("pays", "skipped", { code: "said", detail: "no shop" }),
      ]),
    ],
  }),
  row("intranet", { state: "undone", error: "The panel's server has no room." }),
  row("docs", { state: "skipped", before: [finding("Form", [point("opens", "skipped")])] }),
];

const DETAIL: SeriesDetail = {
  id: "s1",
  name: "Contact *form*",
  ticket: "71234",
  on: "copies",
  state: "failed",
  askedBy: "admin@example.com",
  createdAt: "2026-12-31T22:00:00.000Z",
  finishedAt: "2026-12-31T22:41:12.000Z",
  actionId: "a1",
  counts: { waiting: 0, running: 0, passed: 1, failed: 1, skipped: 1, undone: 1, stopped: 0 },
  recipe: {
    name: "Contact *form*",
    on: "copies",
    projects: ROWS.map(({ project }) => ({ project, values: {} })),
    values: {},
    prepare: [],
    checks: [{ name: "Form", in: "web", script: "true" }],
    change: [{ in: "web", script: "true" }],
    keepFailed: false,
  },
  rows: ROWS,
};

const page: PageWords = ({ code }) => `page ${code}`;

describe("what a series found", () => {
  it("is a table, then what does not hold, for a ticket", () => {
    expect(seriesMarkdown(DETAIL, "en", page)).toBe(
      [
        "**Contact \\*form\\*** · ticket 71234 · checked on copies · 2026-12-31 22:41 UTC",
        "",
        "| Project | Result | Form |",
        "| --- | --- | --- |",
        "| shop | passes | 1/2 → 2/2 |",
        "| blog | fails | 1/2 → 0/2 |",
        "| intranet | could not be checked | – |",
        "| docs | not concerned | not concerned |",
        "",
        "4 projects: 1 fails, 1 could not be checked, 1 passes, 1 is not concerned.",
        "",
        "What does not hold:",
        "",
        "- **intranet**: The panel's server has no room.",
        "- **blog** · Form · opens: broken by the change, it ended with the code 3: a \\| b",
        "- **blog** · Form · sends: still fails",
        "",
      ].join("\n"),
    );
  });

  it("is said in French too, with one and several apart", () => {
    const counts = { waiting: 0, running: 0, passed: 9, failed: 2, skipped: 0, undone: 0, stopped: 0 };
    expect(seriesSummary({ counts }, "fr")).toBe("11 projets : 2 échouent, 9 réussissent.");
    expect(seriesSummary({ counts: { ...counts, passed: 1, failed: 0 } }, "fr")).toBe(
      "1 projet : 1 réussit.",
    );
    const said = seriesMarkdown(DETAIL, "fr", page);
    expect(said).toContain("| blog | échoue | 1/2 → 0/2 |");
    expect(said).toContain(
      "- **blog** · Form · opens : cassé par le changement, il s'est terminé avec le code 3",
    );
  });

  it("says nothing more when all of it holds", () => {
    const rows = ROWS.slice(0, 1);
    const said = seriesMarkdown({ ...DETAIL, ticket: null, rows }, "en", page);
    expect(said).not.toContain("What does not hold");
    expect(said).not.toContain("ticket");
  });

  it("is a line for each point in a spreadsheet, where nothing passes for a formula", () => {
    const nasty = row("shop", {
      before: [finding("Form", [point("=1+1", "failed", { code: "exit_code", detail: 'it said "no"' })])],
    });
    expect(seriesCsv({ rows: [nasty, ...ROWS.slice(1)] }, "en", page).split("\r\n")).toEqual([
      "project,result,check,point,before,after,effect,why",
      `"shop","passed","Form","'=1+1","failed","","","it ended with the code it said ""no"""`,
      '"blog","failed","Form","opens","passed","failed","broken","it ended with the code 3: a | b"',
      '"blog","failed","Form","sends","failed","failed","still_failing",""',
      '"blog","failed","Form","pays","","skipped","","no shop"',
      `"intranet","undone","","","","","","The panel's server has no room."`,
      '"docs","skipped","Form","opens","skipped","","",""',
      "",
    ]);
  });

  it("says how many more there are, where there are too many to describe them all", () => {
    const many = Array.from({ length: 3 }, (_, index) => point(`field ${index}`, "failed"));
    const form = finding("Form", many);
    const long = { ...form, counts: { ...form.counts, failed: 15, passed: 7 }, omitted: 19 };
    const rows = [row("shop", { state: "failed", error: "The copy is still there.", after: [long] })];
    expect(seriesRest({ rows })).toEqual([{ project: "shop", check: "Form", count: 12 }]);
    expect(seriesMarkdown({ ...DETAIL, rows }, "en", page)).toContain(
      "- **shop** · Form · field 2\n- **shop** · Form: 12 more do not hold\n",
    );
    expect(seriesMarkdown({ ...DETAIL, rows }, "fr", page)).toContain(
      "- **shop** · Form : 12 autres ne tiennent pas\n",
    );
    // In a spreadsheet, what is said of the whole project has a line of its own, and so has what is left out.
    const lines = seriesCsv({ rows }, "en", page).split("\r\n");
    expect(lines.slice(1, 3)).toEqual([
      `"shop","failed","","","","","","The copy is still there."`,
      `"shop","failed","Form","field 0","","failed","",""`,
    ]);
    expect(lines.at(-2)).toBe('"shop","failed","Form","","","","","19 more points are not listed"');
    const one = { ...form, counts: { ...form.counts, failed: 4 }, omitted: 1 };
    expect(seriesCsv({ rows: [row("shop", { before: [one] })] }, "fr", page)).toContain(
      "1 autre point n'est pas listé",
    );
  });

  it("says where a project is at, then how it came out, without waiting for its copy to go", () => {
    expect(seriesStanding({ state: "running", doing: "copy" }, "en")).toBe("being copied");
    expect(seriesStanding({ state: "running", doing: null }, "fr")).toBe("en cours");
    expect(seriesStanding({ state: "passed", doing: "remove" }, "en")).toBe("passes, copy being removed");
    expect(seriesStanding({ state: "failed", doing: "remove" }, "fr")).toBe(
      "échoue, suppression de la copie",
    );
    expect(seriesStanding({ state: "failed", doing: null }, "fr")).toBe("échoue");
  });

  it("tells two points of one name apart", () => {
    const twice = row("shop", {
      state: "failed",
      before: [finding("Form", [point("field", "passed"), point("field", "failed")])],
      after: [finding("Form", [point("field", "failed"), point("field", "failed")])],
    });
    expect(seriesFlaws({ rows: [twice] }).map(({ effect }) => effect)).toEqual(["broken", "still_failing"]);
  });

  it("counts what applies, and says it in words when nothing does", () => {
    const cell = (points: SeriesPoint[]) =>
      seriesCellText(seriesCell({ before: [finding("Form", points)], after: null }, "Form"), "en");
    expect(cell([point("a", "passed"), point("b", "skipped"), point("c", "undone")])).toBe("1/2");
    expect(cell([point("a", "skipped")])).toBe("not concerned");
    expect(seriesCellText(seriesCell({ before: null, after: null }, "Form"), "fr")).toBe("–");
  });

  it("says once what the change has nothing to do with", () => {
    const [none, one] = [
      finding("Form", [point("Form", "skipped")]),
      finding("Form", [point("Form", "passed")]),
    ];
    const text = (before: SeriesFinding, after: SeriesFinding) =>
      seriesCellText(seriesCell({ before: [before], after: [after] }, "Form"), "en");
    expect(text(none, none)).toBe("not concerned");
    expect(text(none, one)).toBe("not concerned → 1/1");
    expect(text(one, none)).toBe("1/1 → not concerned");
    expect(text(one, one)).toBe("1/1 → 1/1");
  });

  it.each([
    [{ code: "missing", detail: "2/3" }, "only 2 of 3 points came", "seulement 2 points sur 3"],
    [
      { code: "time_limit", detail: "10" },
      "it was still running after 10 min",
      "il tournait encore après 10 min",
    ],
    [
      { code: "gone", detail: null },
      "it was said before the change, and not after it",
      "il était dit avant le changement, et plus après",
    ],
    [
      { code: "cut", detail: null },
      "a part of what it printed is missing",
      "une partie de ce qu'il a écrit manque",
    ],
    [{ code: "not_run", detail: null }, "it did not run", "il n'a pas tourné"],
    [{ code: "not_run", detail: "web is stopped" }, "web is stopped", "web is stopped"],
    [{ code: "said", detail: null }, null, null],
    [null, null, null],
  ] as const)("says why in both languages: %j", (note, english, french) => {
    expect(whyOf({ note, problem: null }, "en", page)).toBe(english);
    expect(whyOf({ note, problem: null }, "fr", page)).toBe(french);
  });

  it("says what a check that is ready to use found in the language of whoever reads it", () => {
    const sent: SeriesPoint = {
      ...point("Before a choice, nothing is sent to a measurement tool", "failed", {
        code: "said",
        detail: "Tool: tool.example.com/collect",
      }),
      ready: { code: "nothing-sent-before", reason: "without-consent", page: null },
    };
    const policy: SeriesPoint = {
      ...point("/contact: The page has a content policy", "passed"),
      ready: { code: "has-a-policy", reason: null, page: "/contact" },
    };
    expect(pointName(sent, "fr")).toBe("Avant tout choix, rien n'est envoyé à un outil de mesure");
    expect(pointName(policy, "fr")).toBe("/contact : La page a une politique de contenu");
    expect(pointName(policy, "en")).toBe(policy.name);
    expect(whyOf(sent, "en", page)).toMatch(
      /^What is sent says itself .+ Tool: tool\.example\.com\/collect$/,
    );
    expect(whyOf(policy, "en", page)).toBeNull();

    const rows = [row("shop", { state: "failed", before: [finding("Cookies", [sent, policy])] })];
    const found = { ...DETAIL, rows, recipe: { ...DETAIL.recipe, checks: [{ name: "Cookies" }] } };
    expect(seriesMarkdown(found, "fr", page)).toContain("Avant tout choix, rien n'est envoyé");
    expect(seriesCsv(found, "fr", page)).toContain("/contact : La page a une politique de contenu");
    // A series of before they were there says nothing of it.
    const { ready: _, ...older } = point("Form", "passed");
    expect(pointName(older, "fr")).toBe("Form");
  });

  it("leaves what is wrong with a page to whoever has the words for it", () => {
    const problem = { code: "blank" } as PageProblem;
    expect(whyOf({ note: null, problem }, "en", page)).toBe("page blank");
  });
});
