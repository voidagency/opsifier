import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ActionEntry,
  OutsideLogCount,
  OutsideLogCountList,
  OutsideProgram,
  OutsideProgramKey,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { outsideDeliveriesOf } from "../../../apps/server/src/features/outside-deliveries/service";
import { Elsewhere } from "../../../apps/server/src/features/outside-deliveries/testing";
import { outsideSitesOf } from "../../../apps/server/src/features/outside-sites/service";
import { GOOD, HOST, StandIn } from "../../../apps/server/src/features/outside-sites/testing";
import * as settings from "../../../apps/server/src/features/server/settings";
import { TEST_PASSWORD } from "../../../apps/server/src/testing/harness";
import { type LivePanel, startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { type CliResult, cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

/** What the log of a site elsewhere says, from a command line, with its real program on the other side. */

const line = (at: string, address: string, code: number, agent = "Mozilla/5.0") =>
  `203.0.113.7 - - [${at} +0000] "GET ${address} HTTP/2.0" ${code} 512 "-" "${agent}"\n`;
const LOG = [
  line("01/Nov/2026:00:00:10", "/", 200),
  line("01/Nov/2026:10:00:00", "/shop/one", 200),
  line("01/Nov/2026:10:00:01", "/old", 404, "Googlebot/2.1"),
  line("02/Nov/2026:10:00:00", "/shop/two", 503),
  line("02/Nov/2026:10:00:01", "/old?from=mail", 404),
  line("02/Nov/2026:23:59:00", "/older", 404),
].join("");

let panel: LivePanel;
let folder: string;
let cli: TestedCli;
let there: Elsewhere;

const run = (...argv: string[]): Promise<CliResult> => cli.run(argv);
const textOf = async (...argv: string[]): Promise<string> => {
  const { code, stdout, stderr } = await run(...argv, "--text");
  expect(code, stderr).toBe(0);
  return stdout;
};

/** A command, while the cron of that server comes by as often as it takes. */
async function carried(argv: readonly string[], env: Record<string, string> = {}): Promise<CliResult> {
  let isOver = false;
  const base = { OPSIFIER_URL: panel.url, OPSIFIER_API_KEY: key };
  const ended = cli.run(argv, { env: { ...base, ...env } }).finally(() => {
    isOver = true;
  });
  while (!isOver) {
    await there.run();
  }
  return ended;
}

let key: string;
const COUNT = ["outside", "count", "Shop", "--day", "2026-11-02"] as const;

beforeEach(async () => {
  panel = await startLivePanel();
  const { deps } = panel.context;
  vi.spyOn(settings, "getPanelDomainSettings").mockReturnValue({
    ...settings.getPanelDomainSettings(deps),
    url: panel.url,
  });
  there = new Elsewhere();
  const shop = new StandIn({ pages: { "/": {} } });
  shop.shown = { ...GOOD, end: deps.now() + 60 * 86_400_000 };
  Object.assign(outsideSitesOf(deps), { reach: shop, pace: { pauseMs: 0, againMs: 0 } });
  outsideDeliveriesOf(deps).exchange.lookMs = 1;
  const site = await panel.session<{ id: string }>("POST", "/api/v1/outside-sites", {
    host: HOST,
    name: "Shop",
    expectations: [{ kind: "page", path: "/" }],
  });
  const program = `/api/v1/outside-sites/${site.body.id}/program`;
  const steps = { logs: "cat access.log" };
  const saved = await panel.session<OutsideProgram>("PUT", program, { steps });
  const made = await panel.session<OutsideProgramKey>("POST", `${program}/key`);
  there.write("program", saved.body.text);
  there.write("key", made.body.text);
  there.write("access.log", LOG);
  expect(await there.run()).toEqual({ exitCode: 0, said: "" });
  // A key that is no session: nothing of this changes anything over there.
  key = (await panel.createKey({ name: "robot", level: "write" })).token;
  folder = await mkdtemp(join(tmpdir(), "opsifier-outside-logs-"));
  cli = cliFor({ url: panel.url, key }, folder, (code) =>
    panel.session("POST", `/api/v1/auth/cli/requests/${code}/approve`, { currentPassword: TEST_PASSWORD }),
  );
});

afterEach(async () => {
  there.remove();
  await panel.close();
  await rm(folder, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("counting what the log of a site elsewhere says", () => {
  it("is what a program can be there for alone, and then nothing is said of versions", async () => {
    await cli.signIn();
    const program = await textOf("outside", "program", "Shop");
    expect(program).toMatch(/^Program +ready$/m);
    expect(program).toContain("\n  logs\n    cat access.log\n");
    const listed = await textOf("outside", "deliveries", "Shop");
    for (const words of ["Runs", "Versions allowed", "Minutes to be as before"]) {
      expect(`${program}${listed}`).not.toContain(words);
    }
  });

  it("gives the numbers of a day, with a key, and no line of the log", async () => {
    const counted = await carried([...COUNT, "--path", "/shop/*,/nobody", "--wait", "--text"]);
    expect(counted.code, counted.stderr).toBe(0);
    const [following, ...rest] = counted.stdout.split("\n");
    expect(following).toContain("Shop: the program on its server comes by once a minute");
    expect(rest.join("\n")).toBe(
      [
        "Shop, 2 November 2026 (UTC)",
        "3 answers: 404 (2), 503 (1).",
        "",
        "ADDRESS  503",
        "/shop/*  1",
        "/nobody  0",
        "",
        "NOT FOUND  TIMES",
        "/old       1",
        "/older     1",
        "",
      ].join("\n"),
    );
    expect(counted.stdout).not.toContain("203.0.113");
  });

  it("gives each day its own numbers when there are several, and says them in French", async () => {
    const argv = ["outside", "count", "Shop", "--from", "2026-11-01", "--until", "2026-11-02"];
    const counted = await carried([...argv, "--wait", "--text", "--note", "#7"], { LANG: "fr_FR.UTF-8" });
    expect(counted.code, counted.stderr).toBe(0);
    expect(counted.stdout).toContain("Shop, du 1er novembre 2026 au 2 novembre 2026 (UTC)\n6 réponses : ");
    expect(counted.stdout).toMatch(
      /^JOUR +200 +404 +503\n1er novembre 2026 +2 +1 +0\n2 novembre 2026 +0 +2 +1$/m,
    );

    const listed = await cli.run(["outside", "counts", "Shop", "--text"], {
      env: { OPSIFIER_URL: panel.url, OPSIFIER_API_KEY: key, LANG: "fr_FR.UTF-8" },
    });
    expect(listed.stdout).toMatch(
      /^\S+ \S+: du 1er novembre 2026 au 2 novembre 2026 \(UTC\)\n {2}6 réponses : .+\n {2}demandé par admin@example\.com, #7, \S+\n$/,
    );
  });

  it("is one number a line for a spreadsheet, now or later", async () => {
    const table = await carried([...COUNT, "--csv", "--wait"]);
    expect(table.code, table.stderr).toBe(0);
    expect(table.stdout.split("\r\n")).toEqual([
      "what,date,from,until,address,answer,count",
      '"all","2026-11-02","2026-11-02T00:00:00.000Z","2026-11-03T00:00:00.000Z","","404","2"',
      '"all","2026-11-02","2026-11-02T00:00:00.000Z","2026-11-03T00:00:00.000Z","","503","1"',
      '"missing","2026-11-02","2026-11-02T00:00:00.000Z","2026-11-03T00:00:00.000Z","/old","404","1"',
      '"missing","2026-11-02","2026-11-02T00:00:00.000Z","2026-11-03T00:00:00.000Z","/older","404","1"',
      "",
    ]);
    expect((await run("outside", "counts", "Shop", "--csv")).stdout).toBe(table.stdout);
  });

  it("leaves out what it is told to, and says so", async () => {
    const counted = await carried([
      "outside",
      "count",
      "Shop",
      "--from",
      "2026-11-01",
      "--until",
      "2026-11-02T12:00:00Z",
      "--except",
      "2026-11-02T10:00:00Z/2026-11-02T10:00:01Z",
      "--agent",
      "googlebot",
      "--tz",
      "Europe/Paris",
      "--wait",
      "--text",
    ]);
    expect(counted.code, counted.stderr).toBe(0);
    expect(counted.stdout).toContain(
      [
        "Shop, from 1 November 2026 at 00:00 to 2 November 2026 at 13:00 (Europe/Paris)",
        "1 answer: 404 (1).",
        "Only what calls itself “googlebot”.",
        "Leaving out from 2 November 2026 at 11:00 to 2 November 2026 at 11:00.",
      ].join("\n"),
    );
  });

  it("warns of a number that is less than it looks, in the list as well", async () => {
    there.write("access.log", line("02/Nov/2026:10:00:00", "/", 200));
    const counted = await carried([...COUNT, "--wait", "--text"]);
    const doubt = "[?] The log only begins on 2 November 2026 at 10:00: what came before is missing";
    expect(counted.stdout).toContain(doubt);
    const listed = await textOf("outside", "counts", "Shop");
    expect(listed).toContain(`  ${doubt}`);
    // And each can be read again by what the list calls it.
    const id = /, (\S+)\n$/.exec(listed)?.[1] ?? "";
    expect(await textOf("outside", "counts", "Shop", id)).toContain(doubt);
    expect(jsonOf<OutsideLogCount>(await run("outside", "counts", "Shop", id))).toMatchObject({ id });
    expect((await run("outside", "counts", "Shop", "nobody")).code).toBe(2);
    // A table holds nothing but numbers, and goes alone in a file: it is said beside it.
    const table = await run("outside", "counts", "Shop", "--csv");
    expect(table.stderr).toContain(doubt.replace("[?] ", ""));
    expect(table.stdout).toMatch(/^what,date/);
    expect(table.stdout).not.toContain("only begins");

    // A day that the log says nothing of has no zero of its own.
    const both = ["outside", "count", "Shop", "--from", "2026-11-01", "--until", "2026-11-02"];
    expect((await carried([...both, "--wait", "--text"])).stdout).toMatch(
      /^DAY +200\n1 November 2026 +-\n2 November 2026 +1$/m,
    );
  });

  it("fails the command when nothing was counted, with the reason", async () => {
    there.write("access.log", "hello\n");
    for (const more of [[], ["--csv"]]) {
      const failed = await carried([...COUNT, "--wait", ...more]);
      expect([failed.code, failed.stdout]).toEqual([1, ""]);
      expect(errorOf(failed)).toMatchObject({
        code: "outside_not_counted",
        message: expect.stringContaining("Shop: Nothing was counted: none of the lines it was given (1)"),
      });
    }
    // There is nothing to put in a table either.
    expect((await run("outside", "counts", "Shop", "--csv")).code).toBe(2);
    const { counts } = jsonOf<OutsideLogCountList>(await run("outside", "counts", "Shop", "--limit", "1"));
    expect(counts).toMatchObject([{ status: "failed", reason: "not_a_log" }]);
    expect((await run("outside", "counts", "Shop", counts[0]?.id ?? "", "--csv")).code).toBe(1);
  });

  it("goes on without the command, and is there when it is asked for", async () => {
    expect(await textOf("outside", "counts", "Shop")).toBe(
      "Nothing of the access log of Shop was counted yet.\n",
    );
    const begun = jsonOf<ActionEntry>(await run(...COUNT));
    expect(begun.type).toBe("outside.count");
    await there.run();
    await vi.waitFor(async () => {
      const { counts } = jsonOf<OutsideLogCountList>(await run("outside", "counts", "Shop"));
      expect(counts).toMatchObject([{ id: begun.id, status: "counted" }]);
    });
  });

  it.each([
    [["outside", "count", "Shop"], "--day 2026-12-31"],
    [["outside", "count", "Shop", "--from", "2026-11-01"], "--day 2026-12-31"],
    [[...COUNT, "--until", "2026-11-03"], "keep one way"],
    [[...COUNT, "--csv"], "add --wait"],
    [[...COUNT, "--except", "2026-11-02"], "2026-11-02"],
    [["outside", "count", "--day", "2026-11-02"], "<site>"],
  ])("says what is missing: %j", async (argv, message) => {
    const refused = await run(...argv);
    expect([refused.code, errorOf(refused).code]).toEqual([2, "usage"]);
    expect(errorOf(refused).message).toContain(message);
  });

  it("has the panel say what is no day, and no zone", async () => {
    for (const argv of [
      ["outside", "count", "Shop", "--day", "31/12/2026"],
      [...COUNT, "--tz", "Mars/Base"],
    ]) {
      const refused = await run(...argv);
      expect([refused.code, errorOf(refused).code]).toEqual([2, "validation_failed"]);
    }
  });
});
