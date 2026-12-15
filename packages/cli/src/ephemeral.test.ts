import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionEntry, CapacityGateState, ProjectList, ProjectSummary } from "@opsifier/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PASSWORD } from "../../../apps/server/src/testing/harness";
import { type LivePanel, startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

let panel: LivePanel;
let folder: string;
let key: string;
let cli: TestedCli;

const approve = (code: string) =>
  panel.session("POST", `/api/v1/auth/cli/requests/${code}/approve`, { currentPassword: TEST_PASSWORD });

beforeAll(async () => {
  panel = await startLivePanel();
  key = (await panel.createKey({ name: "ephemeral", level: "write" })).token;
  folder = await mkdtemp(join(tmpdir(), "opsifier-ephemeral-"));
  cli = cliFor({ url: panel.url, key }, folder, approve);
});

afterAll(async () => {
  await panel.close();
  await rm(folder, { recursive: true, force: true });
});

const HOUR_MS = 3_600_000;
const hoursFromNow = (date: string | undefined) => (Date.parse(date ?? "") - Date.now()) / HOUR_MS;
const projectNames = async () => {
  const { body } = await panel.session<ProjectList>("GET", "/api/v1/projects");
  return body.projects.map(({ name }) => name);
};
const projectOf = async (name: string) =>
  (await panel.session<ProjectSummary>("GET", `/api/v1/projects/${name}`)).body;

describe("duplicating a project", () => {
  it("makes the copy, deploys nothing when told so, and gives it an end", async () => {
    const result = await cli.run([
      "duplicate",
      "shop",
      "shop-copy",
      "--no-deploy",
      "--expires",
      "3d",
      "--wait",
    ]);

    expect(result.code).toBe(0);
    expect(jsonOf<ActionEntry>(result)).toMatchObject({ type: "project.duplicate", status: "succeeded" });
    const copy = await projectOf("shop-copy");
    expect(copy.services).toMatchObject([{ name: "web", status: "undeployed" }]);
    expect(copy.expiry?.deleteVolumes).toBe(false);
    expect(hoursFromNow(copy.expiry?.expiresAt)).toBeCloseTo(72, 0);
  });

  it("stays for good when it is given no end", async () => {
    expect((await cli.run(["duplicate", "shop", "shop-kept", "--no-data", "--no-deploy"])).code).toBe(0);

    expect((await projectOf("shop-kept")).expiry).toBeNull();
  });

  it("refuses a name that is taken, as the panel does", async () => {
    const result = await cli.run(["duplicate", "shop", "secret"]);

    expect(result.code).toBe(6);
    expect(errorOf(result).code).toBe("project_exists");
  });

  it("needs both names, and an end for the volumes to go with", async () => {
    expect((await cli.run(["duplicate", "shop"])).code).toBe(2);
    const result = await cli.run(["duplicate", "shop", "shop-other", "--delete-volumes"]);

    expect(result.code).toBe(2);
    expect(errorOf(result).message).toContain("--expires");
    expect(await projectNames()).not.toContain("shop-other");
  });
});

describe("the end of a project", () => {
  it("is chosen when the project is created", async () => {
    const result = await cli.run(["create", "trial", "--expires", "12h", "--delete-volumes"]);

    expect(result.code).toBe(0);
    expect(jsonOf<ProjectSummary>(result).expiry?.deleteVolumes).toBe(true);
    expect(hoursFromNow(jsonOf<ProjectSummary>(result).expiry?.expiresAt)).toBeCloseTo(12, 0);
  });

  it("is never given to a project that was there before", async () => {
    const result = await cli.run(["create", "shop/other", "--image", "nginx:1.27", "--expires", "7d"]);

    expect(result.code).toBe(2);
    expect(errorOf(result).message).toContain("opsifier expiry set shop");
    expect((await projectOf("shop")).services.map(({ name }) => name)).toEqual(["web"]);
  });

  it("is set once confirmed, with what goes spelled out first", async () => {
    const refused = await cli.run(["expiry", "set", "shop-copy", "2w"]);
    expect(refused.code).toBe(2);
    expect(errorOf(refused).message).toContain("shop-copy");
    expect(errorOf(refused).message).toContain("--yes");
    expect(hoursFromNow((await projectOf("shop-copy")).expiry?.expiresAt)).toBeCloseTo(72, 0);

    const set = await cli.run(["expiry", "set", "shop-copy", "2w", "--yes"]);
    expect(set.code).toBe(0);
    expect(hoursFromNow(jsonOf<ProjectSummary>(set).expiry?.expiresAt)).toBeCloseTo(14 * 24, 0);
  });

  it("keeps what was chosen about the volumes when only the date moves", async () => {
    const volumesOf = async (...flags: string[]) =>
      jsonOf<ProjectSummary>(await cli.run(["expiry", "set", "trial", "3d", "--yes", ...flags])).expiry
        ?.deleteVolumes;

    expect(await volumesOf()).toBe(true);
    expect(await volumesOf("--keep-volumes")).toBe(false);
    expect(await volumesOf()).toBe(false);
    expect(await volumesOf("--delete-volumes")).toBe(true);
    expect((await cli.run(["expiry", "set", "trial", "3d", "--delete-volumes", "--keep-volumes"])).code).toBe(
      2,
    );
  });

  it("takes a date with its time, read on this machine's clock", async () => {
    const tomorrow = new Date(Date.now() + 26 * HOUR_MS);
    const two = (value: number) => String(value).padStart(2, "0");
    const typed = `${tomorrow.getFullYear()}-${two(tomorrow.getMonth() + 1)}-${two(tomorrow.getDate())}T${two(tomorrow.getHours())}:30`;

    const result = await cli.run(["expiry", "set", "shop-copy", typed, "--yes"]);

    expect(jsonOf<ProjectSummary>(result).expiry?.expiresAt).toBe(new Date(typed).toISOString());
  });

  it.each(["5", "tomorrow", "2026-12-31", "7x"])("refuses %s before anything is sent", async (value) => {
    expect((await cli.run(["expiry", "set", "shop-copy", value, "--yes"])).code).toBe(2);
  });

  it("is shown, and cleared", async () => {
    const shown = await cli.run(["expiry", "trial", "--text"]);
    expect(shown.stdout).toContain("trial is removed on");
    expect(shown.stdout).toContain("and their volumes");

    expect(jsonOf<ProjectSummary>(await cli.run(["expiry", "clear", "trial"])).expiry).toBeNull();
    expect((await cli.run(["expiry", "trial", "--text"])).stdout).toContain("stays until");
  });

  it("is out of reach of an operator's key, as the panel refuses it", async () => {
    const cookie = await panel.createMember("operator@example.com", [{ project: "shop", role: "operator" }]);
    const operator = (await panel.createKey({ name: "operator", level: "write" }, cookie)).token;
    const theirs = cliFor({ url: panel.url, key: operator }, folder, approve);

    expect((await theirs.run(["expiry", "set", "shop", "7d", "--yes"])).code).toBe(4);
    expect((await theirs.run(["duplicate", "shop", "shop-theirs"])).code).toBe(4);
    expect((await projectOf("shop")).expiry).toBeNull();
  });
});

describe("the load past which ephemeral projects are held back", () => {
  it("is for a person, and says how to become one", async () => {
    const result = await cli.run(["capacity"]);

    expect(result.code).toBe(3);
    expect(errorOf(result).code).toBe("session_required");
    expect(errorOf(result).hint).toContain("opsifier login --web");
  });

  it("changes one limit at a time once signed in, the key still being there", async () => {
    expect((await cli.signIn()).code).toBe(0);

    const before = jsonOf<CapacityGateState>(await cli.run(["capacity"]));
    const set = await cli.run(["capacity", "set", "--memory", "85"]);

    expect(set.code).toBe(0);
    expect(jsonOf<CapacityGateState>(set).settings).toEqual({ ...before.settings, memoryPercent: 85 });
    expect(jsonOf<CapacityGateState>(await cli.run(["capacity", "off"])).settings).toEqual({
      ...before.settings,
      memoryPercent: 85,
      enabled: false,
    });
    expect(jsonOf<CapacityGateState>(await cli.run(["capacity", "on"])).settings.enabled).toBe(true);
  });

  it("refuses a limit that says nothing, and leaves one out of bounds to the panel", async () => {
    expect((await cli.run(["capacity", "set"])).code).toBe(2);
    expect((await cli.run(["capacity", "set", "--memory", "lots"])).code).toBe(2);
    expect((await cli.run(["capacity", "on", "--memory", "85"])).code).toBe(2);
    expect((await cli.run(["capacity", "set", "--memory", "400"])).code).toBe(2);
  });

  it("is what opsifier api reaches as that person, and not with the key", async () => {
    const withKey = await cli.run(["api", "GET", "/server/capacity-gate"]);
    expect(withKey.code).toBe(4);
    expect(errorOf(withKey).hint).toContain("--person");

    const asPerson = await cli.run(["api", "GET", "/server/capacity-gate", "--person"]);
    expect(asPerson.code).toBe(0);
    expect(jsonOf<CapacityGateState>(asPerson).settings.memoryPercent).toBe(85);
  });
});
