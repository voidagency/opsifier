import { outsideLogRequest } from "@opsifier/contract";
import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import { ApiError } from "../../lib/api";
import { type CountDraft, countRefusal, firstDraft, problemsOf, requestOf, withFirstDay } from "./form";

/** Which sentence is said, whatever the language. */
const t = ((key: string, values?: { line?: number; problem?: string }) =>
  values?.line === undefined ? key : `${key} ${values.line}: ${values.problem}`) as unknown as TFunction;

const draft = (more: Partial<CountDraft> = {}): CountDraft => ({
  from: "2026-12-31",
  until: "2026-12-31",
  timeZone: "Europe/Paris",
  paths: "",
  agent: "",
  note: "",
  ...more,
});

describe("what to count", () => {
  it("is yesterday at first, for whoever asks and where they are", () => {
    const now = Date.parse("2027-01-01T10:30:00Z");
    expect(firstDraft(now, "Europe/Paris")).toEqual(draft());
    expect(firstDraft(now, "Pacific/Kiritimati")).toMatchObject({ from: "2027-01-01", until: "2027-01-01" });
    expect(problemsOf(firstDraft(), t)).toEqual({});
  });

  it("stays one day when that is what it was, or when the last one would come first", () => {
    expect(withFirstDay(draft(), "2026-12-25")).toEqual({ from: "2026-12-25", until: "2026-12-25" });
    expect(withFirstDay(draft({ from: "2026-12-20" }), "2026-12-25")).toEqual({ from: "2026-12-25" });
    expect(withFirstDay(draft({ from: "2026-12-20" }), "2027-01-02")).toEqual({
      from: "2027-01-02",
      until: "2027-01-02",
    });
  });

  it("is asked for as it was typed, one address a line", () => {
    const typed = draft({ paths: " /contact \n\n/shop/*\n", agent: " Googlebot", note: " " });
    expect(requestOf(typed)).toEqual({
      from: "2026-12-31",
      until: "2026-12-31",
      timeZone: "Europe/Paris",
      paths: ["/contact", "/shop/*"],
      agent: " Googlebot",
      note: null,
    });
    expect(outsideLogRequest.parse(requestOf(typed)).agent).toBe("Googlebot");
  });

  it.each([
    [{ from: "" }, { from: "problems.from" }],
    [{ from: "2027-01-02" }, { until: "problems.backwards" }],
    [{ from: "2026-11-01" }, { until: "problems.tooLong" }],
    [{ timeZone: "Mars/Base" }, { timeZone: "problems.timeZone" }],
    [{ timeZone: "" }, { timeZone: "problems.timeZone" }],
    [{ paths: "/a\n/b?c=d" }, { paths: "problems.line 2: problems.query" }],
    [{ paths: "/a*b" }, { paths: "problems.line 1: problems.star" }],
    [{ paths: "/a\n/b\n/a" }, { paths: "problems.line 3: problems.twice" }],
    [{ paths: "contact" }, { paths: "problems.line 1: problems.path" }],
    [
      { paths: Array.from({ length: 51 }, (_, index) => `/${index}`).join("\n") },
      { paths: "problems.paths" },
    ],
    [{ agent: "a'b" }, { agent: "problems.agent" }],
    [{ note: "x".repeat(201) }, { note: "problems.note" }],
  ])("says what is wrong, in one sentence a field: %j", (more, problems) => {
    expect(problemsOf(draft(more), t)).toEqual(problems);
  });

  it("puts what the panel refuses in the same words", () => {
    const failure = new ApiError(400, "validation_failed", "Some fields need attention.", {
      from: "This is yet to come",
      "paths.1": "This is there twice",
    });
    expect((countRefusal(failure, t) as ApiError).fields).toEqual({
      from: "problems.ahead",
      "paths.1": "problems.line 2: problems.twice",
    });
  });
});
