import { describe, expect, it } from "vitest";
import {
  compareSeries,
  MAX_SERIES_PROJECTS,
  MAX_SERIES_VALUES,
  type SeriesFinding,
  type SeriesOutcome,
  seriesRecipe,
} from "./series";

const recipe = {
  name: "Series",
  projects: ["shop"],
  checks: [{ name: "Up", in: "web", script: "true" }],
};
const wrongIn = (part: Record<string, unknown>): string[] => {
  const { error } = seriesRecipe.safeParse({ ...recipe, ...part });
  return (error?.issues ?? []).map(({ path, message }) => `${path.join(".")}: ${message}`);
};

describe("a recipe", () => {
  it("is on copies, changes nothing and keeps nothing unless it says so", () => {
    expect(seriesRecipe.parse(recipe)).toEqual({
      ...recipe,
      on: "copies",
      projects: [{ project: "shop", values: {} }],
      values: {},
      prepare: [],
      change: [],
      keepFailed: false,
    });
  });

  it("goes through as it was kept, to be run again", () => {
    const kept = seriesRecipe.parse({
      ...recipe,
      ticket: "71234",
      projects: ["shop", { project: "blog", values: { site: "front" } }],
      prepare: [{ start: ["db", "web"] }],
      change: [{ in: "web", file: "/a", content: "" }],
    });
    expect(seriesRecipe.parse(JSON.parse(JSON.stringify(kept)))).toEqual(kept);
  });

  it.each([
    [{ change: [{ in: "web" }] }, ["change.0.start: Say one thing to do: start, script, image or file"]],
    [
      { change: [{ in: "web", script: "true", image: "a" }] },
      ["change.0.image: Say one thing to do: start, script, image or file"],
    ],
    [{ change: [{ script: "true" }] }, ["change.0.in: Say in which service"]],
    [{ change: [{ start: ["web"], in: "web" }] }, ["change.0.in: Name the services to start under start"]],
    [{ change: [{ in: "web", file: "/a" }] }, ["change.0.content: A file goes with its content"]],
    [
      { change: [{ in: "web", image: "a", content: "b" }] },
      ["change.0.content: A file goes with its content"],
    ],
    [{ change: [{ in: "web", image: "a", minutes: 3 }] }, ["change.0.minutes: Only a script takes a time"]],
    [{ change: [{ in: "web", image: "a\nb" }] }, ["change.0.image: Only one line"]],
    [{ checks: [] }, ["checks: Add at least one check"]],
    [
      { checks: [{ name: "Up", in: "web" }] },
      [
        "checks.0.script: Say one thing to check with: script, run, pages, firstVisit, signIn or contentPolicy",
      ],
    ],
    [
      { checks: [{ name: "Up", in: "web", run: "look", minutes: 3 }] },
      ["checks.0.minutes: Only a script written here takes a time"],
    ],
    [
      { checks: [{ name: "Up", in: "web", pages: ["contact"] }] },
      ["checks.0.pages.0: Start with a slash, such as /contact"],
    ],
    [{ checks: [recipe.checks[0], recipe.checks[0]] }, ["checks.1.name: Another check has this name"]],
    [{ projects: ["shop", { project: "shop" }] }, ["projects: A project is there twice"]],
    [{ values: { copy: "a" } }, ["values.copy: The panel gives this one itself"]],
    [
      { values: { PATH: "/tmp" } },
      ["values.PATH: Use small letters, digits and underscores, starting with a letter"],
    ],
  ])("is refused with where it is wrong: %j", (part, wrong) => {
    expect(wrongIn(part)).toEqual(wrong);
  });

  it("holds so many projects and values, and nothing it doesn't know", () => {
    const names = Array.from({ length: MAX_SERIES_PROJECTS + 1 }, (_, index) => `p${index}`);
    expect(wrongIn({ projects: names })).toEqual([`projects: At most ${MAX_SERIES_PROJECTS} projects`]);
    expect(wrongIn({ projects: names.slice(1) })).toEqual([]);
    const values = Object.fromEntries(Array.from({ length: MAX_SERIES_VALUES + 1 }, (_, i) => [`v${i}`, ""]));
    expect(wrongIn({ values })).toEqual([`values: At most ${MAX_SERIES_VALUES} values`]);
    expect(wrongIn({ check: [] })).toHaveLength(1);
    expect(wrongIn({ change: [{ in: "web", script: "true", user: "root" }] })).toHaveLength(1);
  });

  it("changes nothing in the services themselves", () => {
    expect(
      wrongIn({
        on: "services",
        prepare: [{ start: ["web"] }],
        change: [{ start: ["web"] }],
        keepFailed: true,
      }),
    ).toEqual([
      "prepare: Only copies are changed: the services stay as they are",
      "change: Only copies are changed: the services stay as they are",
      "keepFailed: There is no copy to keep",
      "checks.0.script: On the services themselves, only a script they have already can run: name it under run",
    ]);
    const checks = [
      { name: "Saved", in: "web", run: "look" },
      { name: "Pages", in: "web", pages: ["/"] },
    ];
    expect(wrongIn({ on: "services", checks })).toEqual([]);
  });
});

describe("a check that is ready to use", () => {
  const signIn = { path: "/login", page: "/account", user: "someone", password: "{{password}}" };
  const check = (part: object) => ({ checks: [{ name: "Ready", in: "web", ...part }] });

  it("is asked for by its name, with what it looks at", () => {
    for (const part of [
      { firstVisit: { pages: ["/", "/{{page}}"], accept: "Yes to all", allow: ["Google consent mode"] } },
      { signIn: { ...signIn, secret: "{{key}}", fields: { code: "#otp" } } },
      { contentPolicy: { pages: ["/"], policy: "default-src 'self'", enforce: true } },
    ]) {
      expect(wrongIn(check(part))).toEqual([]);
    }
    expect(wrongIn(check({ firstVisit: { pages: [] } }))).toEqual([
      "checks.0.firstVisit.pages: Add at least one page",
    ]);
    expect(wrongIn(check({ firstVisit: { pages: ["/"] }, contentPolicy: { pages: ["/"] } }))).toEqual([
      "checks.0.contentPolicy: Say one thing to check with: script, run, pages, firstVisit, signIn or contentPolicy",
    ]);
  });

  it("puts no password of a service itself in a recipe, which is kept", () => {
    expect(wrongIn({ on: "services", ...check({ signIn }) })).toEqual([
      "checks.0.signIn: A recipe is kept: no password of the services themselves goes in it. Sign in on copies, or from the Tests tab",
    ]);
    expect(wrongIn({ on: "services", ...check({ firstVisit: { pages: ["/"] } }) })).toEqual([]);
  });
});

describe("what a change did", () => {
  const round = (points: Array<[string, SeriesOutcome]>, check = "Form"): SeriesFinding[] => [
    {
      check,
      outcome: "passed",
      counts: { passed: 0, failed: 0, skipped: 0, undone: 0 },
      points: points.map(([name, outcome]) => ({ name, outcome, note: null, problem: null, ready: null })),
      omitted: 0,
      seconds: 1,
    },
  ];

  it("is told point by point, the second of a name apart from the first", () => {
    const before = round([
      ["title", "failed"],
      ["field", "passed"],
      ["field", "failed"],
      ["pay", "skipped"],
      ["old", "passed"],
    ]);
    const after = round([
      ["title", "passed"],
      ["field", "failed"],
      ["field", "failed"],
      ["pay", "failed"],
      ["new", "passed"],
    ]);
    expect(compareSeries({ before, after }).map(({ name, effect }) => [name, effect])).toEqual([
      ["title", "mended"],
      ["field", "broken"],
      ["field", "still_failing"],
      ["pay", null],
      ["old", null],
      ["new", null],
    ]);
  });

  it("is nothing where there was no change", () => {
    const before = round([["title", "failed"]]);
    expect(compareSeries({ before, after: null })).toEqual([
      { check: "Form", name: "title", ready: null, before: "failed", after: null, effect: null },
    ]);
    expect(compareSeries({ before: null, after: null })).toEqual([]);
  });
});
