import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionEntry, ServiceVulnerabilities } from "@opsifier/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type LivePanel, startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { cliFor, jsonOf, type TestedCli } from "./testing";

let panel: LivePanel;
let folder: string;
let cli: TestedCli;

beforeAll(async () => {
  panel = await startLivePanel();
  const { token: key } = await panel.createKey({ name: "scan", level: "write" });
  folder = await mkdtemp(join(tmpdir(), "opsifier-scan-"));
  cli = cliFor({ url: panel.url, key }, folder, async () => undefined);
});

afterAll(async () => {
  await panel.close();
  await rm(folder, { recursive: true, force: true });
});

describe("the known vulnerabilities of an image", () => {
  it("need a running service, then a scan, and say which", async () => {
    expect((await cli.run(["scan", "shop/web", "--text"])).stdout).toContain("deploy it first");
    expect((await cli.run(["scan", "run", "shop/web"])).code).toBe(6);

    await panel.deploy("shop", "web");
    expect((await cli.run(["scan", "shop/web", "--text"])).stdout).toContain("opsifier scan run shop/web");
  });

  it("are given by the scan, which waits for its own end", async () => {
    const result = await cli.run(["scan", "run", "shop/web"]);

    expect(result.code).toBe(0);
    const { body } = await panel.session<ServiceVulnerabilities>(
      "GET",
      "/api/v1/projects/shop/services/web/vulnerabilities",
    );
    expect(jsonOf(result)).toEqual(body);
    expect(body.latest?.summary.total).toBe(2);
  });

  it("are listed the worst first, and can be narrowed down", async () => {
    const lines = async (...flags: string[]) =>
      (await cli.run(["scan", "shop/web", "--text", ...flags])).stdout
        .split("\n")
        .filter((line) => line.includes("DEMO-"))
        .map((line) => line.split(/\s+/)[0]);

    expect(await lines()).toEqual(["critical", "high"]);
    expect(await lines("--severity", "critical")).toEqual(["critical"]);
    expect(await lines("--limit", "1")).toEqual(["critical"]);
    expect((await cli.run(["scan", "shop/web", "--severity", "worst"])).code).toBe(2);
  });

  it("can be looked for without waiting", async () => {
    const result = await cli.run(["scan", "run", "shop/web", "--detach"]);

    expect(result.code).toBe(0);
    expect(jsonOf<ActionEntry>(result)).toMatchObject({ type: "service.scan" });
  });

  it("are not looked for in a box yet, which it says instead of failing", async () => {
    await cli.run(["create", "lab/site", "--box", "empty"]);

    const result = await cli.run(["scan", "lab/site", "--text"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("can't be scanned");
  });
});
