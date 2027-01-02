import type { OutsideExpectation, OutsideFinding, OutsideState } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { type Given, signId, standingsOf } from "./standing";

const sign = (path: string): OutsideExpectation => ({ kind: "closed", path });
const given = (version: string, paths: string[], wasThere = false): Given => ({
  id: version,
  version,
  signs: paths.map(sign),
  wasThere,
});
const found = (states: Record<string, OutsideState>): ReadonlyMap<string, OutsideFinding> =>
  new Map(
    Object.entries(states).map(([path, state]) => {
      const key = signId(sign(path));
      return [key, { key, kind: "closed", state, seen: "answers", params: {} }] as const;
    }),
  );
const said = (ones: Given[], states: Record<string, OutsideState>, running: string | null = null) =>
  standingsOf(ones, { running, findings: found(states) }).map(({ id, standing }) => `${id} ${standing}`);

describe("how what was handed over stands", () => {
  it("takes one that came later to hold what came before, whatever that one's own signs say", () => {
    expect(
      said([given("3", ["/c"]), given("2", ["/b"]), given("1", ["/a"])], {
        "/c": "broken",
        "/b": "held",
        "/a": "broken",
      }),
    ).toEqual(["3 missing", "2 installed", "1 passed"]);
  });

  it("never takes a site that says nothing for one where nothing was installed", () => {
    expect(
      said([given("2", ["/b"]), given("1", ["/a"])], { "/b": "unmeasured", "/a": "unmeasured" }),
    ).toEqual(["2 unknown", "1 unknown"]);
  });

  it("doesn't say that one is gone when what came after can't be told", () => {
    expect(said([given("2", []), given("1", ["/a"], true)], { "/a": "broken" })).toEqual([
      "2 unknown",
      "1 unknown",
    ]);
    expect(said([given("2", []), given("1", ["/a"])], { "/a": "broken" })).toEqual([
      "2 unknown",
      "1 missing",
    ]);
  });

  it("believes the program on the server before what a page shows", () => {
    const both = [given("2", ["/b"]), given("1", ["/a"])];
    expect(said(both, { "/b": "held", "/a": "held" }, "1")).toEqual(["2 missing", "1 installed"]);
    // A version nobody wrote down here: what the pages show is then all there is to tell by.
    expect(said(both, { "/b": "held", "/a": "broken" }, "2-fix")).toEqual(["2 installed", "1 passed"]);
    expect(said([given("2", [])], {}, "2-fix")).toEqual(["2 missing"]);
  });
});
