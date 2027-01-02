import { describe, expect, it } from "vitest";
import { foundPages } from "./found-pages";
import type { PageProblem, TestEntry } from "./service-tabs/site-tests";

const problem = (over: Partial<PageProblem> = {}): PageProblem => ({
  level: "error",
  code: "http-status",
  detail: null,
  url: null,
  status: 500,
  count: 1,
  ...over,
});

const view = (title: string, project: string, problems: PageProblem[] = []): TestEntry => ({
  title,
  project,
  status: problems.some(({ level }) => level === "error") ? "failed" : "passed",
  durationMs: 10,
  pictures: [],
  file: null,
  line: null,
  retries: 0,
  errors: [],
  page: null,
  problems,
  ready: null,
});

describe("foundPages", () => {
  it("makes one page of what a computer and a phone each saw", () => {
    const [page, ...others] = foundPages([view("/", "desktop"), view("/", "phone")]);
    expect(others).toEqual([]);
    expect(page?.path).toBe("/");
    expect(page?.views.map(({ project }) => project)).toEqual(["desktop", "phone"]);
    expect(page?.failed).toBe(false);
  });

  it("says the same problem once, with the screens it was seen on", () => {
    const [page] = foundPages([
      view("/", "desktop", [problem({ count: 2 })]),
      view("/", "phone", [
        problem({ count: 5 }),
        problem({ level: "warning", code: "wide-page", status: null }),
      ]),
    ]);
    expect(page?.problems.map(({ code, count, screens }) => ({ code, count, screens }))).toEqual([
      { code: "http-status", count: 5, screens: ["desktop", "phone"] },
      { code: "wide-page", count: 1, screens: ["phone"] },
    ]);
  });

  it("puts what has to be dealt with first, errors before warnings", () => {
    const pages = foundPages([
      view("/fine", "desktop"),
      view("/slow", "desktop", [problem({ level: "warning", code: "slow-load", status: null })]),
      view("/broken", "desktop", [problem({ level: "warning", code: "slow-load", status: null }), problem()]),
    ]);
    expect(pages.map(({ path }) => path)).toEqual(["/broken", "/slow", "/fine"]);
    expect(pages[0]?.problems.map(({ level }) => level)).toEqual(["error", "warning"]);
  });
});
