import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ActionEntry,
  Approval,
  OutsideDeliveryList,
  OutsideProgram,
  OutsideProgramKey,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { outsideDeliveriesOf } from "../../../apps/server/src/features/outside-deliveries/service";
import { Elsewhere } from "../../../apps/server/src/features/outside-deliveries/testing";
import type { Reach } from "../../../apps/server/src/features/outside-sites/reach";
import { outsideSitesOf } from "../../../apps/server/src/features/outside-sites/service";
import { GOOD, HOST, StandIn } from "../../../apps/server/src/features/outside-sites/testing";
import * as settings from "../../../apps/server/src/features/server/settings";
import { TEST_PASSWORD } from "../../../apps/server/src/testing/harness";
import { type LivePanel, startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { type CliResult, cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

/** New versions of a site elsewhere, from a command line, with its real program on the other side. */

/** The site, whose contact page is lost with 1.4.0. */
class Shop extends StandIn {
  constructor(private readonly there: Elsewhere) {
    super({ pages: { "/": {}, "/contact": {} } });
  }

  override get(url: URL, options: Parameters<Reach["get"]>[1], signal?: AbortSignal) {
    this.pages["/contact"] = this.there.read("version") === "1.4.0\n" ? { status: 500 } : {};
    return super.get(url, options, signal);
  }
}

const PROGRAM = {
  steps: {
    current: "cat version",
    prepare: 'cat version >copy\necho "$PWD/copy"',
    deliver: 'echo "$VERSION" >version',
    back: 'cat "$SAVED" >version',
  },
  versions: "1.*",
  settleMinutes: 0,
};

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
async function carried(...argv: string[]): Promise<CliResult> {
  let isOver = false;
  const ended = run(...argv).finally(() => {
    isOver = true;
  });
  while (!isOver) {
    await there.run();
  }
  return ended;
}

/** Writes the program from here, and puts it with its key on the server of the site. */
async function setUp(): Promise<void> {
  const program = jsonOf<OutsideProgram>(await run("outside", "program", "save", "Shop", "program.json"));
  const key = jsonOf<OutsideProgramKey>(await run("outside", "program", "key", "Shop"));
  there.write("program", program.text);
  there.write("key", key.text);
  there.write("version", "1.3.0\n");
  expect(await there.run()).toEqual({ exitCode: 0, said: "" });
}

beforeEach(async () => {
  panel = await startLivePanel();
  const { deps } = panel.context;
  vi.spyOn(settings, "getPanelDomainSettings").mockReturnValue({
    ...settings.getPanelDomainSettings(deps),
    url: panel.url,
  });
  there = new Elsewhere();
  const shop = new Shop(there);
  shop.shown = { ...GOOD, end: deps.now() + 60 * 86_400_000 };
  Object.assign(outsideSitesOf(deps), { reach: shop, pace: { pauseMs: 0, againMs: 0 } });
  outsideDeliveriesOf(deps).lookAgainMs = 0;
  outsideDeliveriesOf(deps).exchange.lookMs = 1;
  await panel.session("POST", "/api/v1/outside-sites", {
    host: HOST,
    name: "Shop",
    expectations: [
      { kind: "page", path: "/" },
      { kind: "page", path: "/contact" },
    ],
  });
  const { token } = await panel.createKey({ name: "robot", level: "write" });
  folder = await mkdtemp(join(tmpdir(), "opsifier-outside-"));
  await writeFile(join(folder, "program.json"), JSON.stringify(PROGRAM));
  cli = cliFor({ url: panel.url, key: token }, folder, (code) =>
    panel.session("POST", `/api/v1/auth/cli/requests/${code}/approve`, { currentPassword: TEST_PASSWORD }),
  );
});

afterEach(async () => {
  there.remove();
  await panel.close();
  await rm(folder, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("the program of a site elsewhere", () => {
  it("is written, read and given its key by a person, never by a key", async () => {
    for (const argv of [
      ["program", "save", "Shop", "program.json"],
      ["program", "key", "Shop"],
      ["program", "remove", "Shop", "--yes"],
      ["program", "Shop"],
      ["version", "Shop"],
    ]) {
      const refused = await run("outside", ...argv);
      expect([argv, refused.code, errorOf(refused).code]).toEqual([argv, 3, "session_required"]);
    }
    await cli.signIn();

    expect(await textOf("outside", "deliveries", "Shop")).toMatch(/^Program +nobody has written it$/m);
    expect(await textOf("outside", "program", "save", "Shop", "program.json")).toContain(
      "The program of Shop is written. Make its key next",
    );
    expect(await textOf("outside", "deliveries", "Shop")).toMatch(/^Program +has no key yet$/m);

    // The file alone, for it to be sent where it goes. What there is to say of it is said elsewhere.
    const key = await run("outside", "program", "key", "Shop", "--text");
    expect(key.stdout).toMatch(/^# [^\n]+\nheader = "Authorization: Bearer \w+"\n$/);
    expect(key.stderr).toContain("It is shown once");
    expect(await textOf("outside", "program", "save", "Shop", "program.json")).toContain(
      "The one on its server was never heard of.",
    );

    const shown = await textOf("outside", "program", "Shop");
    expect(shown).toContain('  deliver\n    echo "$VERSION" >version\n');
    expect(shown).toContain(
      `    curl -q -sSf -K key ${panel.url}/api/v1/outside-programs/mine -o program.new\n    less program.new\n    mv program.new program\n`,
    );
    expect(shown).toContain(`    * * * * * sh "$HOME/.opsifier/${HOST}/program" >/dev/null 2>&1`);
    const { text } = jsonOf<OutsideProgram>(await run("outside", "program", "Shop"));
    expect(await textOf("outside", "program", "Shop", "--source")).toBe(text);

    expect((await run("outside", "program", "remove", "Shop")).code).toBe(2);
    expect(await textOf("outside", "program", "remove", "Shop", "--yes")).toContain(
      "Take the program and its cron line away from its server.",
    );
    expect((await run("outside", "program", "Shop")).code).toBe(5);
  });

  it("says what a file has wrong, in the panel's words", async () => {
    await cli.signIn();
    await writeFile(
      join(folder, "program.json"),
      JSON.stringify({ ...PROGRAM, steps: { ...PROGRAM.steps, prepare: null } }),
    );
    const refused = await run("outside", "program", "save", "Shop", "program.json");
    expect([refused.code, errorOf(refused).code]).toEqual([2, "validation_failed"]);
    await writeFile(join(folder, "program.json"), "{");
    expect((await run("outside", "program", "save", "Shop", "program.json")).code).toBe(2);
    expect((await run("outside", "program", "save", "Shop")).code).toBe(2);
  });

  it("is tried by asking which version runs", async () => {
    await cli.signIn();
    await setUp();
    const asked = await carried("outside", "version", "Shop", "--wait");
    expect(asked.code, asked.stderr).toBe(0);
    expect(await textOf("outside", "deliveries", "Shop")).toMatch(/^Runs +1\.3\.0, on /m);
    expect(await textOf("outside", "deliveries", "Shop")).toContain("No version of Shop was put online");
  });
});

describe("a new version of a site elsewhere", () => {
  it("is put online by a person, and undone by one as well", async () => {
    await cli.signIn();
    await setUp();
    const put = await carried("outside", "deliver", "Shop", "1.3.1", "--note", "#7", "--person", "--wait");
    expect(put.code, put.stderr).toBe(0);
    expect(there.read("version")).toBe("1.3.1\n");
    const listed = await textOf("outside", "deliveries", "Shop");
    expect(listed).toContain("1.3.1 was put online, in place of 1.3.0.\n  asked by admin@example.com, #7\n");
    expect(listed).toContain("1.3.0 can be brought back.");

    const asked = await run("outside", "back", "Shop", "--person");
    expect([asked.code, errorOf(asked).code]).toEqual([2, "confirmation_required"]);
    expect(errorOf(asked).message).toContain("This brings Shop back from 1.3.1 to 1.3.0.");
    const back = await carried("outside", "back", "Shop", "--yes", "--person", "--wait");
    expect(back.code, back.stderr).toBe(0);
    expect(there.read("version")).toBe("1.3.0\n");
    const again = await run("outside", "back", "Shop", "--yes", "--person");
    expect([again.code, errorOf(again).code]).toEqual([2, "usage"]);
  });

  it("fails the command when it doesn't stay, and the list says what it cost", async () => {
    await cli.signIn();
    await setUp();
    const lost = await carried("outside", "deliver", "Shop", "1.4.0", "--person", "--wait", "--text");
    expect(lost.code).toBe(1);
    expect(lost.stderr).toContain("1.4.0 did not stay: something that was as expected no longer was.");
    expect(there.read("version")).toBe("1.3.0\n");
    expect(await textOf("outside", "deliveries", "Shop")).toMatch(
      /1\.4\.0 did not stay: [^\n]+ 1\.3\.0 is back\.\n {2}\[not ok\] \/contact answers 500/,
    );
    const { deliveries } = jsonOf<OutsideDeliveryList>(await run("outside", "deliveries", "Shop"));
    expect(deliveries).toMatchObject([{ version: "1.4.0", status: "undone", reason: "worse" }]);

    const refused = await run("outside", "deliver", "Shop", "2.0.0", "--person");
    expect([refused.code, errorOf(refused).code]).toEqual([2, "validation_failed"]);
    expect((await run("outside", "deliver", "Shop", "--person")).code).toBe(2);
    expect((await run("outside", "deliveries", "Shop", "--limit", "0")).code).toBe(2);
  });

  it("is asked of a person by whoever only has a key", async () => {
    await cli.signIn();
    await setUp();
    const without = await run("outside", "deliver", "Shop", "1.3.1");
    expect([without.code, errorOf(without).code]).toEqual([2, "usage"]);
    expect(errorOf(without).message).toContain("--reason");

    const asked = await run("outside", "deliver", "Shop", "1.3.1", "--reason", "Ticket 7", "--detach");
    expect(asked.code, asked.stderr).toBe(0);
    const { id, status, calls } = jsonOf<Approval>(asked);
    expect([status, calls[0]?.what.title]).toEqual(["waiting", expect.stringContaining("1.3.1")]);
    expect(there.read("version")).toBe("1.3.0\n");

    let approved: Promise<unknown> | undefined;
    let shown = "";
    await panel.session("DELETE", `/api/v1/approvals/${id}`);
    let isOver = false;
    const ended = cli
      .run(["outside", "deliver", "Shop", "1.3.1", "--reason", "Ticket 7", "--wait"], {
        stderr: (text) => {
          shown += text;
          const waiting = /\/approvals\/([\w-]+)/.exec(shown)?.[1];
          if (waiting !== undefined) {
            approved ??= (async () => {
              const { revision } = (await panel.session<Approval>("GET", `/api/v1/approvals/${waiting}`))
                .body;
              await panel.session("POST", `/api/v1/approvals/${waiting}/approve`, { revision });
            })();
          }
        },
      })
      .finally(() => {
        isOver = true;
      });
    while (!isOver) {
      await there.run();
    }
    const put = await ended;
    await approved;
    expect(put.code, put.stderr).toBe(0);
    expect(jsonOf<ActionEntry>(put).type).toBe("outside.deliver");
    expect(there.read("version")).toBe("1.3.1\n");
  });
});
