import { type EndReason, endReason, type LastEnd } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import type { Translate } from "../../i18n/I18nProvider";
import { en, fr } from "../../i18n/messages";
import { type Language, languages, translate } from "../../i18n/translate";
import { endedText, isOver } from "./ended";

const trees = { en, fr };
const speak =
  (language: Language): Translate =>
  (key, vars) =>
    translate(trees[language], language, key, vars);

const end = (more: Partial<LastEnd> = {}): LastEnd => ({
  reason: "error",
  at: new Date(Date.now() - 5 * 60_000).toISOString(),
  exitCode: 1,
  memoryLimitBytes: null,
  shortOfMemory: false,
  command: null,
  said: null,
  again: false,
  ...more,
});
const DOWN = { status: "failing", replicas: { running: 0, desired: 1 } } as const;
const said = (
  more: Partial<LastEnd>,
  language: Language = "en",
  service: Parameters<typeof endedText>[3] = DOWN,
) => endedText(speak(language), language, end(more), service);

describe("why a service ended", () => {
  it("is said with when, and whether it runs again or keeps ending", () => {
    expect(said({})).toBe("It ended 5 min ago. Its program ended with an error.");
    expect(said({}, "en", { status: "running", replicas: { running: 1, desired: 1 } })).toBe(
      "It ended 5 min ago, and runs again. Its program ended with an error.",
    );
    expect(said({ again: true })).toBe("It keeps ending. Its program ended with an error.");
    expect(said({ reason: "refused", exitCode: null })).toBe("It can't start. Docker could not start it.");
  });

  it("doesn't take one of its containers for the whole of it", () => {
    const two = { status: "running", replicas: { running: 2, desired: 3 } } as const;
    expect(said({}, "en", two)).toBe(
      "One of its containers ended 5 min ago. Its program ended with an error.",
    );
    expect(said({ again: true }, "fr", two)).toContain("Un de ses conteneurs s'arrête sans cesse.");
    expect(said({}, "en", { ...two, replicas: { running: 3, desired: 3 } })).toContain(
      "One of its containers ended 5 min ago, and runs again.",
    );
  });

  it("speaks of the whole service when none of its containers runs", () => {
    const none = { status: "failing", replicas: { running: 0, desired: 3 } } as const;
    expect(said({ again: true }, "en", none)).toContain("It keeps ending.");
  });

  it("doesn't say that it can't start of one that does at last", () => {
    const back = { status: "running", replicas: { running: 1, desired: 1 } } as const;
    const refused = { reason: "refused", exitCode: null, again: true } as const;
    expect(said(refused, "en", back)).toContain("It had trouble starting, and runs now.");
    expect(said(refused, "fr", back)).toContain("Il a eu du mal à démarrer, et tourne maintenant.");
    expect([isOver(end(refused), back), isOver(end(refused), DOWN)]).toEqual([true, false]);
    expect([isOver(end(), back), isOver(end({ again: true }), back), isOver(end(), DOWN)]).toEqual([
      true,
      false,
      false,
    ]);
  });

  it("adds that Linux had stopped one of its programs, when that may not be all there is to it", () => {
    expect(said({ shortOfMemory: true })).toBe(
      "It ended 5 min ago. Its program ended with an error. Linux had stopped one of its programs for lack of memory since it started.",
    );
  });

  it("gives the memory it may use, in the reader's units", () => {
    const starved = { reason: "memory_limit", memoryLimitBytes: 64 * 1024 * 1024 } as const;
    expect(said(starved)).toContain("It was stopped for lack of memory: it may use 64 MB.");
    expect(said(starved, "fr")).toContain("Il a été arrêté faute de mémoire : il a droit à 64 Mo.");
  });

  it("names the command, or gives Docker's words, when there are any", () => {
    expect(said({ reason: "no_command", command: "serve" })).toContain("serve isn't in its image.");
    expect(said({ reason: "no_command" })).toContain("A command it runs, or a library that one needs, isn't");
    expect(said({ reason: "not_executable", command: "/run.sh" })).toContain("/run.sh can't be run.");
    expect(said({ reason: "refused", said: "no such mount" })).toContain("not start it: no such mount");
    expect(said({ reason: "refused" })).toContain("Docker could not start it.");
  });

  it.each(languages.flatMap((language) => endReason.options.map((reason) => [language, reason] as const)))(
    "has words in %s for %s",
    (language, reason) => {
      expect(said({ reason }, language)).not.toContain("service.ended");
    },
  );

  it("takes a reason it doesn't know for an error", () => {
    expect(said({ reason: "something_newer" as EndReason })).toContain("Its program ended with an error.");
  });
});
