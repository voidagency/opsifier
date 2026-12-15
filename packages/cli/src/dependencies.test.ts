import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionEntry, ActionPage, BoxDependencies } from "@opsifier/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type LivePanel, startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

let panel: LivePanel;
let folder: string;
let cli: TestedCli;

const BOX = "/api/v1/projects/lab/services/site/box";

beforeAll(async () => {
  panel = await startLivePanel();
  const { token: key } = await panel.createKey({ name: "deps", level: "write" });
  folder = await mkdtemp(join(tmpdir(), "opsifier-deps-"));
  cli = cliFor({ url: panel.url, key }, folder, async () => undefined);
  await cli.run(["create", "lab/site", "--box", "drupal"]);
  await cli.run(["box", "set", "lab/site", "node=on"]);
});

afterAll(async () => {
  await panel.close();
  await rm(folder, { recursive: true, force: true });
});

const documentOf = async () => (await panel.session<BoxDependencies>("GET", `${BOX}/dependencies`)).body;
const currentOf = async (name: string) =>
  (await documentOf()).report?.projects.flatMap(({ packages }) => packages).find((one) => one.name === name)
    ?.current;
/** How many updates the panel was ever asked for. */
const updates = async () =>
  (await panel.session<ActionPage>("GET", "/api/v1/actions?type=box.dependencies-update&limit=100")).body
    .items.length;
const update = (...argv: string[]) => cli.run(["deps", "update", "lab/site", ...argv]);

describe("the packages of a box", () => {
  it("say what is missing before they can be listed", async () => {
    expect((await cli.run(["deps", "lab/site", "--text"])).stdout).toContain("opsifier deploy lab/site");
    expect((await cli.run(["deps", "check", "lab/site"])).code).toBe(6);

    await cli.run(["deploy", "lab/site", "--wait"]);
    expect((await cli.run(["deps", "lab/site", "--text"])).stdout).toContain("opsifier deps check lab/site");
    const early = await update("--all");
    expect(early.code).toBe(6);
    expect(errorOf(early).code).toBe("dependencies_not_checked");
  });

  it("are given by a check, which waits for its own end", async () => {
    const checked = await cli.run(["deps", "check", "lab/site"]);

    expect(checked.code).toBe(0);
    expect(jsonOf(checked)).toEqual(await documentOf());
    expect((await documentOf()).report?.projects.map(({ folder: place }) => place)).toEqual([".", "theme"]);
    const listed = await cli.run(["deps", "lab/site", "--text"]);
    expect(listed.stdout).toContain("/workspace/theme (npm)");
    expect(listed.stdout).toMatch(/example\/image-tools +1\.4\.2 +1\.4\.3 .*vulnerable \(high, 1\)/);
  });

  it("can be checked without waiting", async () => {
    const started = await cli.run(["deps", "check", "lab/site", "--detach"]);

    expect(jsonOf<ActionEntry>(started)).toMatchObject({ type: "box.dependencies-check" });
    await cli.run(["deps", "check", "lab/site"]);
  });
});

describe("choosing what to update", () => {
  it("takes one way to choose, and one project", async () => {
    expect((await update()).code).toBe(2);
    expect((await update("--all", "--vulnerable")).code).toBe(2);
    expect((await update("--all", "--package", "example/yaml")).code).toBe(2);

    const several = await update("--vulnerable");
    expect(several.code).toBe(2);
    expect(errorOf(several).message).toContain("/workspace (composer), /workspace/theme (npm)");
    expect(await updates()).toBe(0);
  });

  it("names the projects there are when it is given another", async () => {
    const result = await update("--all", "--folder", "nowhere");

    expect(result.code).toBe(5);
    expect(errorOf(result).code).toBe("unknown_project");
    expect(errorOf(result).hint).toBeUndefined();
    expect((await update("--all", "--manager", "pip")).code).toBe(2);
  });

  it("says why a package named here stays where it is, and starts nothing", async () => {
    const unknown = await update("--package", "example/framework,example/nothing");
    expect(unknown.code).toBe(6);
    expect(errorOf(unknown).message).toContain("example/nothing");

    const held = await update("--package", "example/testing");
    expect(held.code).toBe(6);
    expect(errorOf(held).message).toContain("--latest takes it to 6.0.0");
    expect((await update("--package", "example/http-client", "--latest")).code).toBe(6);
    expect(await updates()).toBe(0);
  });
});

describe("updating packages", () => {
  it("takes the vulnerable ones of one project, named as the box or as the shell writes it", async () => {
    const result = await update("--vulnerable", "--folder", "/workspace");

    expect(result.code).toBe(0);
    expect(jsonOf<BoxDependencies>(result).lastUpdate?.results).toMatchObject([
      { name: "example/image-tools", outcome: "updated", to: "1.4.3" },
      { name: "example/yaml", outcome: "updated", to: "4.1.3" },
    ]);
    expect(await currentOf("example/framework")).toBe("10.2.1");
  });

  it("is done, and not a mistake, when nothing is left to update", async () => {
    const before = await updates();

    const result = await update("--vulnerable", "--folder", ".", "--text");

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Nothing to update.");
    expect(await updates()).toBe(before);
  });

  it("goes past what the project allows only when told to", async () => {
    const result = await update("--package", "example/testing", "--latest");

    expect(result.code).toBe(0);
    expect(jsonOf<BoxDependencies>(result).lastUpdate?.results).toMatchObject([
      { name: "example/testing", from: "5.0.0", to: "6.0.0", outcome: "updated" },
    ]);
  });

  it("says which ones stayed, and that the rest is still to be committed", async () => {
    const result = await update("--all", "--manager", "composer", "--text");

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Updated: 2 of 3.");
    expect(result.stdout).toContain("example/calendar stays at 2.0.1: Problem 1");
    expect(result.stdout).toContain("opsifier git lab/site");
  });

  it("fails when not one could be updated", async () => {
    const result = await update("--package", "example/calendar");

    expect(result.code).toBe(1);
    expect(errorOf(result).code).toBe("action_failed");
    expect(errorOf(result).message).toContain("example/calendar could not be updated");
  });
});

describe("what an update cannot fix", () => {
  /** The document of the last check, as if it had found this: the simulated box is always the same. */
  const withFinding = async (compatible: string | null, latest: string | null): Promise<typeof fetch> => {
    const document = await documentOf();
    const [first] = document.report?.projects ?? [];
    const found = {
      name: "example/stuck",
      direct: true,
      development: false,
      constraint: "^1.0",
      current: "1.0.0",
      compatible,
      latest,
      deprecated: null,
    };
    const advisory = {
      id: "DEMO-1",
      packageName: "example/stuck",
      severity: "high",
      title: "Example",
      affected: "<2",
      url: null,
    };
    const projects = [{ ...first, packages: [found], advisories: [advisory] }];
    const answer = JSON.stringify({ ...document, report: { ...document.report, projects } });
    return async (input, init) =>
      String(input).endsWith("/box/dependencies") && init?.method === "GET"
        ? new Response(answer, { headers: { "content-type": "application/json" } })
        : fetch(input, init);
  };

  it("is named when only --latest goes far enough", async () => {
    const result = await cli.run(["deps", "update", "lab/site", "--vulnerable", "--text"], {
      fetch: await withFinding(null, "2.0.0"),
    });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Nothing to update.");
    expect(result.stdout).toMatch(/Still vulnerable.*example\/stuck 1\.0\.0.*--latest/);
  });

  it("is named when there is no version to move to", async () => {
    const result = await cli.run(["deps", "update", "lab/site", "--all", "--text"], {
      fetch: await withFinding(null, null),
    });

    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/Still vulnerable, with no newer version.*example\/stuck 1\.0\.0/);
  });
});
