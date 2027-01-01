import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionEntry, OutsideReading, OutsideSite, OutsideSiteList } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { outsideSitesOf } from "../../../apps/server/src/features/outside-sites/service";
import { HOST, StandIn } from "../../../apps/server/src/features/outside-sites/testing";
import { TEST_PASSWORD } from "../../../apps/server/src/testing/harness";
import { type LivePanel, startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { type CliResult, cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

/** The sites elsewhere, from a command line: a key reads them, a person says which. */

let panel: LivePanel;
let folder: string;
let cli: TestedCli;
let site: StandIn;

const run = (...argv: string[]): Promise<CliResult> => cli.run(argv);
const textOf = async (...argv: string[]): Promise<string> => {
  const { code, stdout, stderr } = await run(...argv, "--text");
  expect(code, stderr).toBe(0);
  return stdout;
};
const WANTED = {
  host: HOST,
  name: "Shop",
  expectations: [
    { kind: "page", path: "/" },
    { kind: "closed", path: "/admin" },
  ],
};
const write = (body: unknown) => writeFile(join(folder, "site.json"), JSON.stringify(body));
const save = async (body: unknown = WANTED) => {
  await write(body);
  const saved = await run("outside", "save", "site.json");
  expect(saved.code, saved.stderr).toBe(0);
  return jsonOf<OutsideSite>(saved);
};
/** Lets the minute between two readings go by. */
const later = () => panel.context.advance(2 * 60_000);

beforeEach(async () => {
  panel = await startLivePanel();
  site = new StandIn({ pages: { "/admin": { status: 403 } } });
  site.shown = { ...(site.shown as object), end: panel.context.deps.now() + 60 * 86_400_000 } as never;
  Object.assign(outsideSitesOf(panel.context.deps), { reach: site, pace: { pauseMs: 0, againMs: 0 } });
  const { token } = await panel.createKey({ name: "office", level: "write" });
  folder = await mkdtemp(join(tmpdir(), "opsifier-outside-"));
  cli = cliFor({ url: panel.url, key: token }, folder, async (code) => {
    await panel.session("POST", `/api/v1/auth/cli/requests/${code}/approve`, {
      currentPassword: TEST_PASSWORD,
    });
  });
});

afterEach(async () => {
  await panel.close();
  await rm(folder, { recursive: true, force: true });
});

describe("opsifier outside", () => {
  it("has a person add, change and remove a site, never a key", async () => {
    await write(WANTED);
    for (const argv of [
      ["outside", "save", "site.json"],
      ["outside", "remove", "Shop", "--yes"],
    ]) {
      const refused = await run(...argv);
      expect([argv, refused.code, errorOf(refused).code]).toEqual([argv, 3, "session_required"]);
      expect(errorOf(refused).hint).toContain("opsifier login --web");
    }
    expect((await cli.signIn()).code).toBe(0);

    expect(await textOf("outside", "save", "site.json")).toContain("Shop was added.");
    await write({ ...WANTED, reference: "Ticket 7" });
    expect(await textOf("outside", "save", "site.json")).toContain("Shop was there already");
    expect(jsonOf<OutsideSiteList>(await run("outside")).sites).toMatchObject([
      { name: "Shop", reference: "Ticket 7" },
    ]);

    const asked = await run("outside", "remove", "Shop");
    expect([asked.code, errorOf(asked).code]).toEqual([2, "confirmation_required"]);
    expect(await textOf("outside", "remove", "Shop", "--yes")).toContain("no longer looked at");
    expect(await textOf("outside")).toContain("No site elsewhere is looked at yet.");
    expect((await run("outside", "show", "Shop")).code).toBe(5);
  });

  it("says what a file has wrong, in the panel's words", async () => {
    await cli.signIn();
    await write({ ...WANTED, host: "10.0.0.4" });
    const refused = await run("outside", "save", "site.json");
    expect([refused.code, errorOf(refused).code]).toEqual([2, "validation_failed"]);
    await writeFile(join(folder, "site.json"), "{");
    expect((await run("outside", "save", "site.json")).code).toBe(2);
  });

  it("reads a site, and succeeds only when all of it was seen to hold", async () => {
    await cli.signIn();
    const { id } = await save();
    expect(await textOf("outside")).toContain("never read");
    expect(await textOf("outside", "show", "Shop")).toContain("Not read yet.");
    expect(await textOf("outside", "history", "Shop")).toContain("Nothing was read of Shop yet.");

    later();
    const held = await run("outside", "check", "Shop", "--wait");
    expect(held.code, held.stderr).toBe(0);
    expect(jsonOf<OutsideReading>(held).verdict).toBe("held");

    later();
    site.pages["/admin"] = {};
    const broken = await run("outside", "check", id, "--wait", "--text");
    expect(broken.code).toBe(1);
    expect(broken.stdout).toMatch(/\[not ok\] \/admin is open[^\n]*\n\[ok\] \/ answers 200/);
    expect(broken.stderr).toContain("Shop was not seen to be as expected: 1 not as expected.");

    const shown = await textOf("outside", "show", "Shop");
    expect(shown).toMatch(/\[not ok\] \/admin is closed\n +\/admin is open[^\n]*\n\[ok\] \/ answers 200/);
    expect(await textOf("outside", "history", "Shop", "--limit", "1")).toMatch(
      /1 not as expected \(asked by office\)\n {2}\[not ok\] \/admin is open.*\nThere are older ones\./,
    );
    expect(await textOf("outside")).toMatch(/^Shop +www\.shop\.example +1 not as expected/m);
    const french = await cli.run(["outside", "show", "Shop", "--text"], {
      env: {
        LANG: "fr_FR.UTF-8",
        OPSIFIER_URL: panel.url,
        OPSIFIER_API_KEY: (await panel.createKey({})).token,
      },
    });
    expect(french.stdout).toContain("[écart] /admin est fermée");
    expect(french.stdout).toContain("/admin est ouverte : elle répond 200.");
  });

  it("never takes a site that doesn't answer for one that holds", async () => {
    await cli.signIn();
    await save();
    later();
    site.pages["/"] = "refused";
    const silent = await run("outside", "check", "Shop", "--wait");
    expect([silent.code, errorOf(silent).code]).toEqual([1, "outside_not_held"]);
    expect(errorOf(silent).message).toContain("2 not measured");
    expect(jsonOf<OutsideReading>(silent).verdict).toBe("unmeasured");
  });

  it("returns at once without --wait, and passes the panel's refusals on", async () => {
    await cli.signIn();
    await save();
    later();
    const asked = await run("outside", "check", "Shop");
    expect(asked.code, asked.stderr).toBe(0);
    expect(jsonOf<ActionEntry>(asked).type).toBe("outside.read");
    expect((await run("outside", "check", "Nobody")).code).toBe(5);
    expect((await run("outside", "history", "Shop", "--limit", "half")).code).toBe(2);
    expect((await run("outside", "show", "Shop", "--wait")).code).toBe(2);
    expect((await run("outside", "watch")).code).toBe(2);
  });
});
