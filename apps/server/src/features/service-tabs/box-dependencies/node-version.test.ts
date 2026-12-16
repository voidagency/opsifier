import { boxModule, pinnedRelease } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { adviceOn, nodeMismatch } from "./node-version";
import { RecordedProject } from "./testing";

/** The Node.js of each line that a box can have, as they are built today. */
const releases = boxModule("node").versions.map(({ pin }) => pinnedRelease(pin) ?? "");
const [oldest = "", , newest = ""] = releases;

const asking = (engines: unknown, version = "v24.0.0") =>
  nodeMismatch(
    new RecordedProject("lock", { "package.json": JSON.stringify({ name: "site", engines }) }, () => ({
      stdout: `${version}\n`,
    })),
  );

describe("the Node.js a project asks for", () => {
  it("is a newer build of the line the box has, when there is one that suits it", async () => {
    const [major, minor] = newest.split(".");
    expect(await asking({ node: `>=${newest}` }, `v${major}.0.0`)).toEqual({
      wanted: `>=${newest}`,
      current: `${major}.0.0`,
      available: newest,
    });
    expect(Number(minor)).toBeGreaterThan(0);
  });

  it("is another line, when the one of the box has none that suits it", async () => {
    expect(await asking({ node: `^${newest}` }, `v${oldest}`)).toMatchObject({ available: newest });
  });

  it("can be one that no box has", async () => {
    expect(await asking({ node: ">=99" })).toEqual({ wanted: ">=99", current: "24.0.0", available: null });
  });

  it.each([
    ["the box has it", { node: ">=20" }],
    ["it asks for none", {}],
    ["it says nothing of what it runs on", undefined],
    ["what it asks for can't be read", { node: "the newest one" }],
  ])("is no concern when %s", async (_what, engines) => {
    expect(await asking(engines)).toBeNull();
  });

  it("is no concern in a box whose Node.js doesn't say what it is", async () => {
    expect(await asking({ node: ">=99" }, "sh: node: not found")).toBeNull();
  });
});

describe("what to do about it", () => {
  it.each([
    [
      "26.15.0",
      "This project asks for Node.js >=26.15.0, and this box has 26.13.0. Deploy the box again to get 26.15.0.",
    ],
    [
      "28.1.0",
      "This project asks for Node.js >=26.15.0, and this box has 26.13.0. Choose Node.js 28 in the box's modules and deploy it again.",
    ],
    [
      null,
      "This project asks for Node.js >=26.15.0, and this box has 26.13.0. This panel has no version that suits it.",
    ],
  ])("with %s at hand", (available, advice) => {
    expect(adviceOn({ wanted: ">=26.15.0", current: "26.13.0", available })).toBe(advice);
  });
});
