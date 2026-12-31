import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type LivePanel, startLivePanel } from "../../../apps/server/src/testing/live-panel";
import pkg from "../package.json" with { type: "json" };
import { cliFor, errorOf, type TestedCli } from "./testing";

let panel: LivePanel;
let folder: string;
let cli: TestedCli;
let key: string;

beforeAll(async () => {
  panel = await startLivePanel();
  key = (await panel.createKey({ name: "hints", level: "write" })).token;
  folder = await mkdtemp(join(tmpdir(), "opsifier-hints-"));
  cli = cliFor({ url: panel.url, key }, folder, async () => undefined);
});

afterAll(async () => {
  await panel.close();
  await rm(folder, { recursive: true, force: true });
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A panel of this version which has no such operation, as one from before it was made. */
const panelWithout =
  (missing: RegExp, version: string, asked: string[] = []): typeof fetch =>
  async (input, init) => {
    const { pathname } = new URL(String(input));
    asked.push(pathname);
    if (pathname === "/api/v1/system/info") {
      return json({ version, serverIp: null, simulated: false });
    }
    return missing.test(pathname)
      ? json({ error: { code: "not_found", message: "Not found." } }, 404)
      : fetch(input, init);
  };

describe("something the panel answers is not there", () => {
  const argv = ["duplicate", "shop", "shop-copy"];

  it("may be something this panel does not have yet, when it is older than the command line", async () => {
    const result = await cli.run(argv, { fetch: panelWithout(/\/duplicate$/, "0.20.0") });

    expect(result.code).toBe(5);
    expect(errorOf(result).hint).toContain("0.20.0");
    expect(errorOf(result).hint).toContain(pkg.version);
  });

  it("is said the same way in text, and in French", async () => {
    const result = await cli.run([...argv, "--text"], {
      fetch: panelWithout(/\/duplicate$/, "0.20.0"),
      env: { OPSIFIER_URL: panel.url, OPSIFIER_API_KEY: key, LANG: "fr_FR.UTF-8" },
    });

    expect(result.stderr).toContain("Erreur : Not found.");
    expect(result.stderr).toContain("Conseil : Ce panneau est en version 0.20.0");
  });

  it("is only out of reach when the panel is as recent as the command line, or more", async () => {
    for (const version of [pkg.version, "99.0.0", "not a version"]) {
      const result = await cli.run(argv, { fetch: panelWithout(/\/duplicate$/, version) });

      expect(errorOf(result).hint, version).toContain("cannot reach it");
      expect(errorOf(result).hint, version).not.toContain(pkg.version);
    }
  });

  it("is not a matter of version when the panel says what is missing", async () => {
    const asked: string[] = [];

    const result = await cli.run(["status", "shop/nothing"], {
      fetch: panelWithout(/never/, "0.20.0", asked),
    });

    expect(errorOf(result)).toMatchObject({ code: "not_found", message: "This service does not exist." });
    expect(asked).not.toContain("/api/v1/system/info");
  });

  it("may be an option that an older panel has never heard of, which did nothing then", async () => {
    const unknown = { dryRun: "Not a field this request accepts" };
    const refusing =
      (version: string): typeof fetch =>
      async (input, init) =>
        new URL(String(input)).pathname.endsWith("/checked-deploys")
          ? json({ error: { code: "validation_failed", message: "Check the fields.", fields: unknown } }, 400)
          : panelWithout(/never/, version)(input, init);
    const tried = ["deploy", "shop/web", "--check", "--dry-run"];

    const old = await cli.run(tried, { fetch: refusing("0.20.0") });
    expect(old.code).not.toBe(0);
    expect(errorOf(old)).toMatchObject({ code: "validation_failed" });
    expect(errorOf(old).hint).toContain("0.20.0");
    expect(errorOf(old).hint).toContain("does not know this option yet. Nothing was done.");

    // One as recent as the command line knows them all: this is a slip, and its age explains nothing.
    const recent = await cli.run(tried, { fetch: refusing(pkg.version) });
    expect(errorOf(recent).hint ?? "").not.toContain(pkg.version);
  });

  it("is a box's on a panel that has boxes and not yet this part of them", async () => {
    await cli.run(["create", "lab/site", "--box", "empty"]);

    const result = await cli.run(["deps", "lab/site"], { fetch: panelWithout(/\/dependencies$/, "0.27.0") });

    expect(result.code).toBe(5);
    expect(errorOf(result).hint).toContain("0.27.0");
  });
});
