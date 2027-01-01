import {
  MAX_OUTSIDE_STEP,
  type OutsideProgram,
  outsideStepNames,
  saveOutsideProgramRequest,
} from "@opsifier/contract";
import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import { ApiError } from "../../lib/api";
import {
  deliveryOf,
  deliveryProblems,
  draftOf,
  onlyCounts,
  type ProgramDraft,
  problemsOf,
  programRefusal,
  requestOf,
} from "./form";
import { program } from "./testing";

/** Which sentence is said and with what, whatever the language. */
const t = ((key: string, values?: object) =>
  values === undefined ? key : `${key} ${Object.values(values).join(", ")}`) as unknown as TFunction;

const draft = (more: Partial<ProgramDraft> = {}): ProgramDraft => ({ ...draftOf(program()), ...more });
const problems = (more: Partial<ProgramDraft>) => problemsOf(draft(more), t);

describe("the form of a program", () => {
  it("starts from what the server would take for what is left out", () => {
    const first = draftOf(null);
    expect(outsideStepNames.map((step) => first[`steps.${step}`])).toEqual(["", "", "", "", ""]);
    const { versions, stepMinutes, settleMinutes } = saveOutsideProgramRequest.parse({
      steps: { current: "cat version", deliver: "./deploy" },
    });
    expect(first).toMatchObject({
      versions,
      stepMinutes: String(stepMinutes),
      settleMinutes: String(settleMinutes),
    });
  });

  it("asks for the program it was filled in from", () => {
    const { steps, versions, stepMinutes, settleMinutes } = program();
    expect(requestOf(draftOf(program()))).toEqual({ steps, versions, stepMinutes, settleMinutes });
    expect(problemsOf(draftOf(program()), t)).toEqual({});
  });

  it("goes without the steps that are left blank", () => {
    const { steps } = requestOf(draft({ "steps.prepare": " \n", "steps.back": "" }));
    expect(steps).toEqual({ ...program().steps, prepare: null, back: null });
    const none: OutsideProgram = program({ steps: { ...program().steps, prepare: null, back: null } });
    expect(draftOf(none)).toMatchObject({ "steps.prepare": "", "steps.back": "" });
  });

  it("can go without all that puts a version online, when it counts what the log says", () => {
    const counting = {
      "steps.current": "",
      "steps.prepare": "",
      "steps.deliver": " \n",
      "steps.back": "",
      "steps.logs": "cat access.log",
    };
    expect(problems(counting)).toEqual({});
    expect(onlyCounts(draft(counting))).toBe(true);
    expect(requestOf(draft(counting)).steps).toEqual({
      current: null,
      prepare: null,
      deliver: null,
      back: null,
      logs: "cat access.log",
    });
    // Neither does half of it, nor a program that does nothing at all.
    expect(problems({ ...counting, "steps.current": "cat version" })).toEqual({
      "steps.deliver": "problems.required 8192, END_OF_STEP",
    });
    expect(Object.keys(problems({ ...counting, "steps.logs": "" }))).toEqual([
      "steps.current",
      "steps.deliver",
    ]);
    expect([onlyCounts(draft()), onlyCounts(draft({ "steps.logs": "cat access.log" }))]).toEqual([
      false,
      false,
    ]);
  });

  it.each([
    ["a step that has to be there", { "steps.current": "" }, "steps.current", "problems.required"],
    ["the other one", { "steps.deliver": " \n " }, "steps.deliver", "problems.required"],
    ["a long one", { "steps.prepare": "x".repeat(MAX_OUTSIDE_STEP + 1) }, "steps.prepare", "problems.long"],
    ["what nobody types", { "steps.back": "echo \u0007" }, "steps.back", "problems.control"],
    ["the line that ends a step", { "steps.deliver": "a\nEND_OF_STEP\nb" }, "steps.deliver", "problems.end"],
    [
      "what no step has saved",
      { "steps.prepare": "", "steps.back": 'restore "$SAVED"' },
      "steps.back",
      "problems.saved",
    ],
    ["versions that can't be", { versions: "prod 1.*" }, "versions", "problems.versions"],
    ["no version at all", { versions: "" }, "versions", "problems.versions"],
    ["no minute", { stepMinutes: "0" }, "stepMinutes", "problems.stepMinutes"],
    ["too many of them", { stepMinutes: "61" }, "stepMinutes", "problems.stepMinutes"],
    ["part of one", { stepMinutes: "1.5" }, "stepMinutes", "problems.stepMinutes"],
    ["a blank, which is no zero", { settleMinutes: " " }, "settleMinutes", "problems.settleMinutes"],
    ["a word", { settleMinutes: "five" }, "settleMinutes", "problems.settleMinutes"],
    ["a long wait", { settleMinutes: "31" }, "settleMinutes", "problems.settleMinutes"],
  ] satisfies Array<[string, Partial<ProgramDraft>, keyof ProgramDraft, string]>)(
    "says what is wrong with %s",
    (_, change, field, sentence) => {
      const found = problems(change);
      expect(Object.keys(found)).toEqual([field]);
      expect(found[field]).toMatch(new RegExp(`^${sentence}( |$)`));
    },
  );

  it("takes no wait at all for the site to settle", () => {
    expect(problems({ settleMinutes: "0" })).toEqual({});
  });

  it("says the same of what the panel refuses, and leaves the rest as it came", () => {
    const refused = programRefusal(
      new ApiError(400, "validation_failed", "Some fields need attention.", {
        "steps.back": "$SAVED is what `prepare` says last, and there is no such step",
        stepMinutes: "At most 60 minutes",
        "steps.deliver": "A rule that is newer than this page",
      }),
      t,
    ) as ApiError;
    expect(refused).toBeInstanceOf(ApiError);
    expect(refused).toMatchObject({ status: 400, code: "validation_failed" });
    expect(refused.fields["steps.back"]).toMatch(/^problems\.saved/);
    expect(refused.fields.stepMinutes).toMatch(/^problems\.stepMinutes/);
    expect(refused.fields["steps.deliver"]).toBe("A rule that is newer than this page");

    const other = new TypeError("Failed to fetch");
    expect(programRefusal(other, t)).toBe(other);
  });
});

describe("the form of a delivery", () => {
  it("sends no note when there is none", () => {
    expect(deliveryOf({ version: "1.4.0", note: "  " })).toEqual({ version: "1.4.0", note: null });
    expect(deliveryOf({ version: "1.4.0", note: "Ticket 12" }).note).toBe("Ticket 12");
  });

  it.each([
    [{ version: "" }, "version", "problems.blank"],
    [{ version: "1.4.0 beta" }, "version", "problems.version"],
    [{ version: "-1.4.0" }, "version", "problems.version"],
    [{ version: `1.${"0".repeat(99)}` }, "version", "problems.version"],
    [{ version: "2.0.0" }, "version", "problems.notAllowed 1.*"],
    [{ version: "1.4.0", note: "x".repeat(201) }, "note", "problems.note"],
  ])("refuses %o", (change, field, sentence) => {
    expect(deliveryProblems({ note: "", ...change }, "1.*", t)).toEqual({ [field]: sentence });
  });

  it("takes a version that the program allows, and spaces around it", () => {
    expect(deliveryProblems({ version: " 1.4.0 ", note: "" }, "1.*", t)).toEqual({});
    expect(deliveryProblems({ version: "2.0.0", note: "" }, "*", t)).toEqual({});
  });
});
