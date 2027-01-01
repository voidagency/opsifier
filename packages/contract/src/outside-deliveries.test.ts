import { describe, expect, it } from "vitest";
import {
  describeOutsideDelivery,
  isOutsideVersion,
  type OutsideDelivery,
  outsideDeliveryReason,
  outsideDeliveryTrouble,
  outsideVersion,
  outsideVersions,
  saveOutsideProgramRequest,
  usesSaved,
} from "./outside-deliveries";

describe("the versions of a site elsewhere", () => {
  it("hold nothing that a shell would read", () => {
    for (const version of ["1.2.3", "prod-0.0.58", "20261231105927", "v2+build.7", "a_b"]) {
      expect([version, outsideVersion.safeParse(version).success]).toEqual([version, true]);
    }
    for (const version of [
      "",
      "-rf",
      ".hidden",
      "1.2/3",
      "1 2",
      "$(id)",
      "1;2",
      "`id`",
      "é",
      "1\n2",
      "x".repeat(101),
    ]) {
      expect([version, outsideVersion.safeParse(version).success]).toEqual([version, false]);
    }
  });

  it("are told apart at once, however many stars they are written with", () => {
    const before = Date.now();
    expect(isOutsideVersion(`${"a*".repeat(40)}b`, "a".repeat(100))).toBe(false);
    expect(Date.now() - before).toBeLessThan(100);
  });

  it("are those its program was written for, with a star for anything", () => {
    expect(isOutsideVersion("*", "1.2.3")).toBe(true);
    expect(isOutsideVersion("prod-1.*", "prod-1.0.54")).toBe(true);
    expect(isOutsideVersion("prod-1.*", "prod-11.0")).toBe(false);
    expect(isOutsideVersion("prod-1.*", "1.0-prod-1.2")).toBe(false);
    expect(isOutsideVersion("1.2.3", "1x2x3")).toBe(false);
    expect(isOutsideVersion("*", "a b")).toBe(false);
    expect(isOutsideVersion("1.*.3", "1.3")).toBe(false);
    expect(isOutsideVersion("a*b*a", "a-b-b-a")).toBe(true);
    for (const versions of ["prod-*", "*.*", "1.2.3"]) {
      expect(outsideVersions.safeParse(versions).success).toBe(true);
    }
    for (const versions of ["", "[a-z]*", "a|b", "$(id)*", "a) id;; *", "?"]) {
      expect([versions, outsideVersions.safeParse(versions).success]).toEqual([versions, false]);
    }
  });
});

describe("the steps of a program", () => {
  const steps = { current: "cat version", deliver: "./deliver $VERSION" };
  const save = (changes: object) => saveOutsideProgramRequest.safeParse({ steps: { ...steps, ...changes } });

  it("are two at least, and the rest has an answer of its own", () => {
    expect(save({}).data).toEqual({
      steps: { ...steps, prepare: null, back: null, logs: null },
      versions: "*",
      stepMinutes: 15,
      settleMinutes: 5,
    });
    expect(save({ deliver: "  \n" }).success).toBe(false);
    expect(save({ current: "a\r\nb\r\n" }).data?.steps.current).toBe("a\nb");
  });

  it("can be the one that prints the log and no other, but not half of what puts a version online", () => {
    const lacking = (given: object) =>
      saveOutsideProgramRequest
        .safeParse({ steps: given })
        .error?.issues.map(({ path, message }) => [path.join("."), message]);
    expect(lacking({ logs: "cat access.log" })).toBeUndefined();
    expect(lacking({ ...steps, logs: "cat access.log" })).toBeUndefined();
    const both = [
      ["steps.current", "Required"],
      ["steps.deliver", "Required"],
    ];
    expect(lacking({})).toEqual(both);
    expect(lacking({ logs: "cat access.log", prepare: "./save" })).toEqual(both);
    expect(lacking({ logs: "cat access.log", current: "cat version" })).toEqual([both[1]]);
    expect(lacking({ logs: "cat access.log", deliver: "./deliver" })).toEqual([both[0]]);
    expect(lacking({ logs: " " })).toEqual([["steps.logs", "Required"]]);
  });

  it("can't end the program they are written in, nor hide something in it", () => {
    expect(save({ deliver: "true\nEND_OF_STEP\nrm -rf /" }).success).toBe(false);
    expect(save({ deliver: "true\u0000" }).success).toBe(false);
    expect(save({ deliver: "true \u001b[2K" }).success).toBe(false);
    expect(save({ deliver: "x".repeat(8193) }).success).toBe(false);
  });

  it("only use what was saved when something saves it", () => {
    expect(save({ back: 'restore "$SAVED"' }).success).toBe(false);
    expect(save({ back: 'restore "$SAVED"', prepare: "save" }).success).toBe(true);
    expect(save({ deliver: 'keep "$SAVED"' }).success).toBe(false);
    expect(save({ deliver: 'keep "$SAVED"', prepare: "save" }).success).toBe(true);
    expect([usesSaved(["a $", "{SAVED:?}"].join("")), usesSaved("a $SAVED_ONE"), usesSaved(null)]).toEqual([
      true,
      false,
      false,
    ]);
  });
});

describe("a delivery in a sentence", () => {
  const told = (changes: Partial<OutsideDelivery>) => ({
    kind: "deliver" as const,
    version: "1.4.0",
    previous: "1.3.0",
    status: "undone" as const,
    reason: "worse" as const,
    trouble: null,
    params: {},
    worse: [
      {
        key: "k",
        kind: "page" as const,
        state: "broken" as const,
        seen: "other_status" as const,
        params: {},
      },
    ],
    ...changes,
  });

  it("says what became of the site, and why", () => {
    expect(describeOutsideDelivery(told({}), "en")).toBe(
      "1.4.0 did not stay: something that was as expected no longer was. 1.3.0 is back.",
    );
    expect(describeOutsideDelivery(told({}), "fr")).toBe(
      "1.4.0 n'est pas restée : une chose qui était comme attendu ne l'était plus. 1.3.0 est revenue.",
    );
    expect(
      describeOutsideDelivery(
        told({ reason: "deliver_failed", params: { exitCode: 124, minutes: 15 } }),
        "fr",
      ),
    ).toBe("1.4.0 n'est pas restée : la mise en place n'a pas abouti en 15 min. 1.3.0 est revenue.");
  });

  it("still holds long after, when another version runs", () => {
    const said = (["running", "delivered"] as const).flatMap((status) =>
      (["deliver", "back"] as const).flatMap((kind) =>
        (["en", "fr"] as const).map((language) =>
          describeOutsideDelivery(told({ kind, status, reason: null, worse: [] }), language),
        ),
      ),
    );
    expect(said).toEqual([
      "1.4.0 is being put online.",
      "1.4.0 est en cours de mise en ligne.",
      "1.4.0 is being brought back.",
      "1.4.0 est en train de revenir.",
      "1.4.0 was put online, in place of 1.3.0.",
      "1.4.0 a été mise en ligne, à la place de 1.3.0.",
      "1.4.0 was brought back, in place of 1.3.0.",
      "1.4.0 a été ramenée, à la place de 1.3.0.",
    ]);
  });

  it("has words for everything that can go wrong, in both languages", () => {
    const params = {
      exitCode: 3,
      backExitCode: 4,
      minutes: 15,
      found: "1.2.0",
      backFound: "1.1.0",
      back: "1.3.0",
      count: 2,
    };
    for (const language of ["en", "fr"] as const) {
      const said = [
        ...outsideDeliveryReason.options.map((reason) =>
          describeOutsideDelivery(told({ status: "stopped", reason, params }), language),
        ),
        ...outsideDeliveryTrouble.options.map((trouble) =>
          describeOutsideDelivery(told({ status: "stuck", trouble, params }), language),
        ),
      ];
      expect(new Set(said).size).toBe(said.length);
      expect(said.filter((sentence) => /undefined|null|NaN/.test(sentence))).toEqual([]);
    }
  });
});
