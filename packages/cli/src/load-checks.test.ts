import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoadCheck, ServiceLoadChecks, StartLoadCheckRequest } from "@opsifier/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadTiming } from "../../../apps/server/src/features/service-tabs/load-checks/measure";
import { type LivePanel, startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { type CliResult, cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

const timing = { ...loadTiming };
const WEB = "/api/v1/projects/shop/services/web/load-checks";

let panel: LivePanel;
let folder: string;
let key: string;
let cli: TestedCli;

beforeAll(async () => {
  Object.assign(loadTiming, { sampleMs: 2, beforeMs: 5, pollMs: 2, afterMs: 5 });
  panel = await startLivePanel();
  Object.assign(panel.context.deps.config, { helperImage: "opsifier:test" });
  ({ token: key } = await panel.createKey({ name: "load", level: "write" }));
  folder = await mkdtemp(join(tmpdir(), "opsifier-load-"));
  cli = cliFor({ url: panel.url, key }, folder, async () => undefined);
});

afterAll(async () => {
  Object.assign(loadTiming, timing);
  await panel.close();
  await rm(folder, { recursive: true, force: true });
});

const tests = (...argv: string[]): Promise<CliResult> => cli.run(["tests", ...argv]);
const textOf = async (...argv: string[]): Promise<string> => (await tests(...argv, "--text")).stdout;
const documentOf = async () => (await panel.session<ServiceLoadChecks>("GET", WEB)).body;

/** What the command asks the panel to measure, seen on its way there. */
async function asked(...argv: string[]): Promise<StartLoadCheckRequest | undefined> {
  let request: StartLoadCheckRequest | undefined;
  await cli.run(["tests", "load", "shop/web", "--confirm", "web", "--detach", ...argv], {
    fetch: (input, init) => {
      if (init?.method === "POST" && String(input).endsWith("/load-checks")) {
        request = JSON.parse(init.body as string) as StartLoadCheckRequest;
        return Promise.resolve(Response.json({ error: { code: "seen", message: "Seen" } }, { status: 409 }));
      }
      return fetch(input, init);
    },
  });
  return request;
}

describe("measuring an app under load", () => {
  it("says why an app can't be measured, and what to do about it", async () => {
    expect(await textOf("loads", "shop/web")).toContain("people depend on it");
    expect(await textOf("loads", "shop/web")).toContain("opsifier duplicate shop shop-try --expires 1d");
    const refused = await tests("load", "shop/web", "--confirm", "web");
    expect(refused.code).toBe(6);
    expect(errorOf(refused).code).toBe("in_production");

    const expiresAt = new Date(panel.context.deps.now() + 86_400_000).toISOString();
    await panel.session("PUT", "/api/v1/projects/shop/expiry", { expiresAt, deleteVolumes: true });
    expect(await textOf("loads", "shop/web")).toContain("opsifier deploy shop/web");
    await panel.deploy("shop", "web");
    expect(await textOf("loads", "shop/web")).toBe(
      "shop/web was never measured under load: opsifier tests load shop/web\n",
    );
  });

  it("says what it is about to do, and waits for the service's name", async () => {
    const alone = await tests("load", "shop/web", "--visitors", "50", "--copies", "1,3");
    expect(errorOf(alone)).toMatchObject({ code: "confirmation_required" });
    expect(errorOf(alone).message).toContain(
      "shop/web is about to run as 1 copy, 3 copies in turn, with 50 visitors for 20 seconds each time. A copy then ends at once",
    );
    expect(errorOf(alone).message).toContain("--confirm web");
    expect(errorOf(await tests("load", "shop/web", "--no-stop")).message).not.toContain("ends at once");
    expect(errorOf(await tests("load", "shop/web", "--confirm", "shop")).code).toBe("confirmation_mismatch");
    expect((await documentOf()).checks).toEqual([]);
  });

  it("waits for the figures, and gives them", async () => {
    const result = await tests("load", "shop/web", "--confirm", "web");
    expect(result.code).toBe(0);
    const check = jsonOf<LoadCheck>(result);
    expect(check).toEqual((await documentOf()).checks[0]);
    expect(check).toMatchObject({ status: "done", copies: [1, 2] });

    const text = await textOf("loads", "shop/web");
    expect(text).toMatch(
      /^shop\/web under load, .*: 10 visitors for 20 seconds each time\.\nThis panel runs without Docker/,
    );
    expect(text).toMatch(/\nCOPIES +PAGES\/S +HALF IN +95 % IN +99 % IN +FAILED +MEMORY +CORES\n1 +\d+\.\d /);
    expect(text).toContain("When a copy ends at once, as four visitors see it:\nCOPIES  FAILED");
    expect(text).not.toContain("One of them in full");
  });

  it("lists those that are kept, and shows one in full", async () => {
    await tests("load", "shop/web", "--confirm", "web", "--copies", "1", "--no-stop", "--path", "/,/contact");
    const { checks } = await documentOf();
    const text = await textOf("loads", "shop/web");
    expect(text).toContain("Page by page, 95 % in:\nPAGE      1\n/ ");
    for (const { id } of checks) {
      expect(text).toContain(id);
    }
    const earlier = checks[1] as LoadCheck;
    expect(jsonOf(await tests("loads", "shop/web", "--run", earlier.id))).toEqual(earlier);
    expect((await tests("loads", "shop/web", "--run", "nothing")).code).toBe(5);
  });

  it("passes on what is asked of it", async () => {
    expect(await asked()).toEqual({
      visitors: 10,
      seconds: 20,
      copies: [1, 2],
      uncached: false,
      stop: true,
      confirm: "web",
    });
    expect(
      await asked(
        ...["--path", "/,/contact", "--visitors", "25", "--seconds", "60", "--copies", "1,2,2,1"],
        ...["--uncached", "--no-stop"],
      ),
    ).toEqual({
      paths: ["/", "/contact"],
      visitors: 25,
      seconds: 60,
      copies: [1, 2, 2, 1],
      uncached: true,
      stop: false,
      confirm: "web",
    });
    for (const wrong of [
      ["--copies", "two"],
      ["--copies", "1,,2"],
      ["--visitors", "many"],
      ["--seconds", "0"],
    ]) {
      expect((await tests("load", "shop/web", "--confirm", "web", ...wrong)).code).toBe(2);
    }
  });
});
