import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OutsideHandover, SaveOutsideHandoverRequest } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { outsideSitesOf } from "../../../apps/server/src/features/outside-sites/service";
import { HOST, StandIn } from "../../../apps/server/src/features/outside-sites/testing";
import { TEST_PASSWORD } from "../../../apps/server/src/testing/harness";
import { type LivePanel, startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { type CliResult, cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

/** Versions that somebody else installs, from a command line. */

const GIVEN: SaveOutsideHandoverRequest = {
  version: "1.3.19",
  brings: "A banner that asks before any cookie.",
  steps: [{ text: "Deploy the new image.", commands: "docker compose up -d" }],
  checks: [{ gesture: "Open the site", expected: "The banner" }],
  back: "Put the image before it back.",
  signs: [{ kind: "page", path: "/", contains: ["Manage cookies"] }],
};

let panel: LivePanel;
let folder: string;
let cli: TestedCli;
let shop: StandIn;

const run = (...argv: string[]): Promise<CliResult> => cli.run(argv);
const textOf = async (...argv: string[]): Promise<string> => {
  const { code, stdout, stderr } = await run(...argv, "--text");
  expect(code, stderr).toBe(0);
  return stdout;
};
async function prepare(changes: Partial<SaveOutsideHandoverRequest> = {}): Promise<CliResult> {
  const file = join(folder, "handover.json");
  await writeFile(file, JSON.stringify({ ...GIVEN, ...changes }));
  return run("outside", "prepare", "Our shop", file, "--text");
}

beforeEach(async () => {
  panel = await startLivePanel();
  shop = new StandIn({ pages: { "/": {} } });
  Object.assign(outsideSitesOf(panel.context.deps), { reach: shop, pace: { pauseMs: 0, againMs: 0 } });
  await panel.session("POST", "/api/v1/outside-sites", {
    host: HOST,
    name: "Our shop",
    expectations: [{ kind: "page", path: "/" }],
  });
  const key = (await panel.createKey({ name: "robot", level: "write" })).token;
  folder = await mkdtemp(join(tmpdir(), "opsifier-outside-handovers-"));
  cli = cliFor({ url: panel.url, key }, folder, (code) =>
    panel.session("POST", `/api/v1/auth/cli/requests/${code}/approve`, { currentPassword: TEST_PASSWORD }),
  );
});

afterEach(async () => {
  await panel.close();
  await rm(folder, { recursive: true, force: true });
});

describe("a version that somebody else installs", () => {
  it("is written with a key, and given by a person", async () => {
    expect(await textOf("outside", "handovers")).toBe("Nothing was handed over yet.\n");
    const written = await prepare();
    expect(written.stdout, written.stderr).toBe(
      '1.3.19 of Our shop is written. Read it: opsifier outside handover "Our shop" 1.3.19 --markdown\n',
    );
    expect((await run("outside", "handed", "Our shop", "1.3.19")).code).not.toBe(0);
    await cli.signIn();
    expect(await textOf("outside", "handed", "Our shop", "1.3.19", "--on", "2026-01-31")).toBe(
      "1.3.19 of Our shop was handed over on 2026-01-31.\n",
    );
    const refused = await prepare({ back: "Another way." });
    expect([refused.code, refused.stderr]).toEqual([
      6,
      expect.stringContaining("It was handed over as it is."),
    ]);
  });

  it("is a document in the language of whoever gets it, and nothing else is printed", async () => {
    await prepare();
    const text = await run("outside", "handover", "Our shop", "1.3.19", "--markdown", "--lang", "fr");
    expect(text.stdout).toMatch(/^# Our shop : installer 1\.3\.19\n/);
    expect(text.stdout).toContain("## Retour arrière");
    const page = await run("outside", "handover", "Our shop", "1.3.19", "--html");
    expect(page.stdout).toMatch(/^<!doctype html>/);
    const both = await run("outside", "handover", "Our shop", "1.3.19", "--html", "--markdown");
    expect(both.code).toBe(2);
    const none = await run("outside", "handover", "Our shop", "9");
    expect(errorOf(none).message).toContain("No version 9 of Our shop was written down.");
  });

  it("is late once somebody had the time, until it is seen there", async () => {
    await prepare();
    await cli.signIn();
    await run("outside", "handed", "Our shop", "1.3.19", "--on", "2026-01-31");
    expect(await textOf("outside", "look", "Our shop", "--wait")).toBe("Our shop: 1.3.19 is not online.\n");
    expect(await textOf("outside", "handovers", "--late")).toMatch(
      /Our shop +1\.3\.19 +2026-01-31 +not online, late/,
    );

    shop.pages["/"] = { body: "Manage cookies" };
    expect(await textOf("outside", "look", "--wait")).toBe("Our shop: 1.3.19 is online.\n");
    expect(await textOf("outside", "handovers", "--late")).toBe("Nothing that was handed over is late.\n");
    const csv = (await run("outside", "handovers", "Our shop", "--csv")).stdout.split("\r\n");
    expect(csv[0]).toContain("site,address,version");
    expect(csv[1]).toContain('"Our shop","www.shop.example","1.3.19"');

    const { handovers } = jsonOf<{ handovers: OutsideHandover[] }>(
      await run("outside", "handovers", "Our shop"),
    );
    expect(handovers[0]?.installedAt).not.toBeNull();
    expect((await run("outside", "forget", "Our shop", "1.3.19")).code).not.toBe(0);
    await textOf("outside", "forget", "Our shop", "1.3.19", "--yes");
    expect(await textOf("outside", "handovers", "Our shop")).toBe(
      "No version of Our shop was written down yet.\n",
    );
  });
});
