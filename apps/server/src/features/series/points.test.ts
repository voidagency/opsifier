import {
  MAX_SERIES_POINTS,
  type PageProblem,
  type ReadyPoint,
  type TestEntry,
  type TestRunDetail,
} from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { findingOf, goneSince, pagePoints, point, readPoints, readyPoints, worstOf } from "./points";

const CHECK = "Form";
const read = (output: string, exitCode = 0, truncated = false) =>
  readPoints(CHECK, { output, exitCode, truncated });
/** Each point as one line, for a list to be read at a glance. */
const brief = (output: string, exitCode?: number, truncated?: boolean) =>
  read(output, exitCode, truncated).map(({ name, outcome, note }) =>
    [name, outcome, ...(note === null ? [] : [note.code, note.detail])].join(" | "),
  );

describe("what a script says it found", () => {
  it("is a line for each point, whichever way the protocol has it written", () => {
    const output = [
      "TAP version 14",
      "1..7",
      "ok 1 - it opens",
      "not ok 2 - it sends",
      "ok it has no number",
      "ok 4",
      "ok - 3 questions are asked",
      "ok 6 - it costs 5 \\# of them",
      "# a remark, which is no point",
      "    ok - a point of a point",
      "okay, that is only a sentence",
      "ok 7 - the end\r",
    ].join("\n");
    expect(brief(output)).toEqual([
      "it opens | passed",
      "it sends | failed",
      "it has no number | passed",
      "Form 4 | passed",
      "3 questions are asked | passed",
      "it costs 5 # of them | passed",
      "a point of a point | passed",
      "the end | passed",
    ]);
  });

  it("takes in the points of a group, which are not among those that were announced", () => {
    expect(brief("1..1\n    1..2\n    ok 1 - a\n    not ok 2 - b\nok 1 - the group")).toEqual([
      "a | passed",
      "b | failed",
      "the group | passed",
    ]);
    expect(brief("1..2\n    ok 1 - a\n    ok 2 - b\nok 1 - the group").at(-1)).toBe(
      "Form | undone | missing | 1/2",
    );
  });

  it("leaves out what doesn't apply, and what is still to be made", () => {
    expect(
      brief("ok 1 - pay # SKIP no shop here\nnot ok 2 - refund # todo\nok 3 - rate # Skipped: closed"),
    ).toEqual([
      "pay | skipped | said | no shop here",
      "refund | skipped | said | todo",
      "rate | skipped | said | closed",
    ]);
  });

  it("doesn't leave out a point for a word that only looks like it", () => {
    expect(
      brief("not ok 1 - the link #skip-content works\nnot ok 2 - # skipping\nnot ok 3 - list # todos"),
    ).toEqual(["the link #skip-content works | failed", "# skipping | failed", "list # todos | failed"]);
    expect(brief("not ok 1 - the #skip link works")).toEqual(["the #skip link works | failed"]);
  });

  it("can say of itself that it doesn't apply, and why", () => {
    expect(brief("1..0 # SKIP no shop here")).toEqual(["Form | skipped | said | no shop here"]);
    expect(brief("1..0 # no shop here")).toEqual(["Form | skipped | said | no shop here"]);
    expect(brief("1..0")).toEqual(["Form | skipped | said | "]);
    expect(brief("1..0 # skip", 1)).toEqual(["Form | skipped | said | ", "Form | failed | exit_code | 1"]);
  });

  it("is one point when it says none, which holds unless it ended with an error", () => {
    expect(brief("all is well")).toEqual(["Form | passed"]);
    expect(brief("")).toEqual(["Form | passed"]);
    expect(brief("looking\nno such table: users\n\n", 2)).toEqual([
      "Form | failed | exit_code | 2: no such table: users",
    ]);
    expect(brief("", 127)).toEqual(["Form | failed | exit_code | 127"]);
  });

  it("never takes what is missing for a good answer", () => {
    expect(brief("1..3\nok - a\nok - b")).toEqual([
      "a | passed",
      "b | passed",
      "Form | undone | missing | 2/3",
    ]);
    expect(brief("1..2")).toEqual(["Form | undone | missing | 0/2"]);
    expect(brief("ok - a\nBail out! no database\nok - b")).toEqual([
      "a | passed",
      "Form | undone | not_run | no database",
    ]);
    // It printed more than is kept: the points that count may be those that are gone.
    expect(brief("ok - z", 0, true)).toEqual(["z | passed", "Form | undone | cut | "]);
    expect(brief("all is well", 0, true)).toEqual(["Form | undone | cut | "]);
    expect(brief("no such table: users", 2, true)).toEqual([
      "Form | failed | exit_code | 2: no such table: users",
    ]);
    // All it said holds, and then it broke down.
    expect(brief("ok - a", 1)).toEqual(["a | passed", "Form | failed | exit_code | 1"]);
    // A script that fails says so with its code too, which is nothing more to say.
    expect(brief("not ok - a", 1)).toEqual(["a | failed"]);
  });

  it("is cut to what a table can hold", () => {
    const [long] = read(`ok - ${"a".repeat(400)}`);
    expect(long?.name).toHaveLength(200);
    expect(long?.name.endsWith("…")).toBe(true);
  });
});

describe("what a script says no more after a change", () => {
  const since = (before: string, after: string, exitCode?: number, truncated?: boolean) =>
    goneSince(read(before), read(after, exitCode, truncated)).map(({ name, outcome, note }) =>
      [name, outcome, note?.code].join(" | "),
    );

  it("is not taken for good, as what is left would look as well without it", () => {
    expect(since("ok - a\nok - b\nnot ok - c", "ok - a")).toEqual(["b | undone | gone", "c | undone | gone"]);
    expect(since("ok - a\nok - b", "ok - b\nok - a\nok - new")).toEqual([]);
    // As many times as it was said.
    expect(since("ok - a\nok - a", "ok - a")).toEqual(["a | undone | gone"]);
    // It applied to nothing there before either.
    expect(since("ok - a\nok - b # SKIP no shop", "ok - a")).toEqual([]);
    expect(since("ok - a\nok - b", "1..0 # SKIP the shop is closed")).toEqual([
      "a | undone | gone",
      "b | undone | gone",
    ]);
  });

  it("is not said again of a check that was cut short, which says it already", () => {
    expect(since("ok - a\nok - b", "ok - a\nBail out! no database")).toEqual([]);
    expect(since("ok - a\nok - b", "1..2\nok - a")).toEqual([]);
    expect(since("ok - a\nok - b", "ok - a", 1)).toEqual([]);
    expect(since("ok - a\nok - b", "ok - b", 0, true)).toEqual([]);
  });
});

describe("what a browser found", () => {
  const problem = (level: "error" | "warning", detail: string) =>
    ({ level, code: "console", detail, url: null, status: null, count: 1 }) as unknown as PageProblem;
  const seen = (title: string, project: string, status: string, problems: PageProblem[] = []) => ({
    title,
    project,
    status,
    problems,
  });

  it("is a point for each page, wrong as soon as one of its two screens is", () => {
    const tests = [
      seen("/", "desktop", "passed"),
      seen("/", "phone", "passed"),
      seen("/contact", "desktop", "passed", [problem("warning", "slow")]),
      seen("/contact", "phone", "failed", [problem("warning", "slow"), problem("error", "it broke")]),
      seen("/late", "desktop", "passed"),
    ] as unknown as TestRunDetail["tests"];
    expect(pagePoints(["/", "/contact", "/late", "/gone"], { tests })).toMatchObject([
      { name: "/", outcome: "passed", problem: null },
      { name: "/contact", outcome: "failed", problem: { detail: "it broke" } },
      // The time was up before the other screen: nobody knows how it is there.
      { name: "/late", outcome: "undone", note: { code: "not_run" } },
      { name: "/gone", outcome: "undone", note: { code: "not_run" } },
    ]);
  });
});

describe("what a check that is ready to use found", () => {
  const seen = (project: "desktop" | "phone", ready: Partial<ReadyPoint>) =>
    ({
      project,
      pictures: [],
      ready: { code: "asked", outcome: "passed", reason: null, page: null, seen: [], more: 0, ...ready },
    }) as unknown as TestEntry;
  const found = (tests: TestEntry[], more: Partial<TestRunDetail> = {}) =>
    readyPoints("Cookies", { tests, errors: [], notes: [], ...more });

  it("is each of its points once, as the screen it is worst on says it", () => {
    expect(
      found([
        seen("desktop", { code: "asked" }),
        seen("phone", { code: "asked", outcome: "failed", reason: "no-banner" }),
        seen("desktop", { code: "no-tool-before", outcome: "warned", reason: "only-manager", seen: ["A"] }),
        seen("phone", { code: "no-tool-before", outcome: "warned", reason: "only-manager", seen: ["A"] }),
        seen("desktop", { code: "has-a-policy", outcome: "undone", page: "/a", seen: ["x", "y"], more: 3 }),
      ]),
    ).toEqual([
      {
        name: "The visitor is asked to choose",
        outcome: "failed",
        note: null,
        problem: null,
        ready: { code: "asked", reason: "no-banner", page: null },
      },
      {
        name: "Before a choice, no measurement tool is loaded",
        outcome: "passed",
        note: { code: "said", detail: "A" },
        problem: null,
        ready: { code: "no-tool-before", reason: "only-manager", page: null },
      },
      {
        name: "/a: The page has a content policy",
        outcome: "undone",
        note: { code: "said", detail: "x, y, +3" },
        problem: null,
        ready: { code: "has-a-policy", reason: null, page: "/a" },
      },
    ]);
  });

  it("is not taken for good when it stopped before its end", () => {
    const tests = [seen("desktop", {})];
    expect(found(tests, { errors: ["The browser stopped."] }).at(-1)).toMatchObject({
      name: "Cookies",
      outcome: "undone",
      note: { code: "not_run", detail: "The browser stopped." },
    });
    expect(found(tests, { notes: [{ code: "out-of-time", detail: null }] }).at(-1)).toMatchObject({
      outcome: "undone",
    });
    expect(found(tests)).toHaveLength(1);
  });
});

describe("what a check comes to", () => {
  it("is the worst of what it found", () => {
    expect(worstOf(["passed", "skipped", "undone", "failed"])).toBe("failed");
    expect(worstOf(["passed", "skipped", "undone"])).toBe("undone");
    expect(worstOf(["skipped", "passed"])).toBe("passed");
    expect(worstOf(["skipped"])).toBe("skipped");
    expect(worstOf([])).toBe("undone");
  });

  it("describes what doesn't hold first, in its own order, and counts the rest", () => {
    const many = Array.from({ length: MAX_SERIES_POINTS + 20 }, (_, index) =>
      point(`p${index}`, index === 110 ? "failed" : index === 115 ? "skipped" : "passed"),
    );
    const finding = findingOf(CHECK, many, 1.5);
    expect(finding).toMatchObject({ check: CHECK, outcome: "failed", omitted: 20, seconds: 1.5 });
    expect(finding.counts).toEqual({ passed: 118, failed: 1, skipped: 1, undone: 0 });
    expect(finding.points).toHaveLength(MAX_SERIES_POINTS);
    expect(finding.points.slice(-2).map(({ name }) => name)).toEqual(["p110", "p115"]);
    expect(finding.points[0]?.name).toBe("p0");
    expect(findingOf(CHECK, many.slice(0, 2), 0).omitted).toBe(0);
  });

  it("describes what doesn't hold in the other round too, without which nobody could tell what changed", () => {
    const round = (wrong: number) =>
      Array.from({ length: MAX_SERIES_POINTS + 20 }, (_, index) =>
        point(`p${index}`, index === wrong ? "failed" : "passed"),
      );
    const { points, omitted } = findingOf(CHECK, round(110), 0, round(118));
    expect(points.slice(-2).map(({ name, outcome }) => [name, outcome])).toEqual([
      ["p110", "failed"],
      ["p118", "passed"],
    ]);
    expect([points.length, omitted]).toEqual([MAX_SERIES_POINTS, 20]);
  });
});
