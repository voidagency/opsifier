import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ActionEntry,
  CheckedDeployDetail,
  CheckedDeploysDocument,
  PageProblem,
} from "@opsifier/contract";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type CheckedDeployRow,
  findCheckedDeploy,
  updateCheckedDeploy,
} from "../../../apps/server/src/features/service-tabs/checked-deploys/repo";
import { type LivePanel, startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { type CliResult, cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

let panel: LivePanel;
let folder: string;
let cli: TestedCli;

const WEB = "/api/v1/projects/shop/services/web";

beforeAll(async () => {
  panel = await startLivePanel();
  const { token: key } = await panel.createKey({ name: "checked", level: "write" });
  folder = await mkdtemp(join(tmpdir(), "opsifier-checked-"));
  cli = cliFor({ url: panel.url, key }, folder, async () => undefined);
});

afterAll(async () => {
  await panel.close();
  await rm(folder, { recursive: true, force: true });
});

/** A copy is named after when it was taken, and the clock of a test only moves when told to. */
const later = (argv: string[]): Promise<CliResult> => {
  panel.context.advance(1000);
  return cli.run(argv);
};
const deploy = (...argv: string[]): Promise<CliResult> => later(["deploy", "shop/web", ...argv]);
const documentOf = async () =>
  (await panel.session<CheckedDeploysDocument>("GET", `${WEB}/checked-deploys`)).body;
const linesOf = ({ stdout }: CliResult) => stdout.split("\n").filter((line) => line !== "");

async function settled(id: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const { status } = (await panel.session<ActionEntry>("GET", `/api/v1/actions/${id}`)).body;
    if (status !== "queued" && status !== "running") {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("The action never ended.");
}

describe("a deployment that proves itself", () => {
  it("says what the service needs before it can be checked", async () => {
    const early = await deploy("--check");
    expect(early.code).toBe(6);
    expect(errorOf(early).code).toBe("service_not_deployed");
    expect((await cli.run(["deployments", "shop/web", "--checked", "--text"])).stdout).toContain(
      "opsifier deploy shop/web --check",
    );
  });

  it("leaves what goes with a check to a check", async () => {
    for (const flags of [["--tag", "1.28"], ["--detach"]]) {
      const refused = await deploy(...flags);
      expect(refused.code).toBe(2);
      expect(errorOf(refused).message).toContain(`${flags[0]} goes with --check.`);
    }
    expect((await documentOf()).items).toEqual([]);
  });

  it("follows it without being asked, and gives what the pages were", async () => {
    const database = { name: "db", engine: "postgres", databaseName: "app", user: "app" };
    const created = await panel.session("POST", "/api/v1/projects/shop/databases", database);
    expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
    await panel.session("PUT", `${WEB}/environment`, {
      env: "DATABASE_URL=postgres://app@shop_db:5432/app",
    });
    await panel.deploy("shop", "db");
    await panel.deploy("shop", "web");

    const result = await deploy("--check", "--tag", "1.28");
    expect(result.code).toBe(0);
    const kept = jsonOf<CheckedDeployDetail>(result);
    expect(kept).toMatchObject({ status: "kept", tag: "1.28", image: "nginx:1.28" });
    expect(kept.databases).toMatchObject([{ service: "db", restored: false }]);
    expect(kept.views.length).toBeGreaterThan(0);
    expect((await documentOf()).items[0]?.id).toBe(kept.id);
  });

  it("ends with exit code 1 when the version did not stay, its pages on standard output", async () => {
    const result = await deploy("--check", "--tag", "broken");
    expect(result.code).toBe(1);
    expect(errorOf(result)).toMatchObject({
      code: "checked_deploy_not_kept",
      message:
        "The new version of shop/web did not stay: Pages that got worse: 1 of 1. Version 2 runs again, with its databases as they were.",
    });
    const reverted = jsonOf<CheckedDeployDetail>(result);
    expect(reverted).toMatchObject({ status: "reverted", reason: "worse", image: "nginx:broken" });
    // Nothing of it was saved.
    expect((await panel.session("GET", `${WEB}/source`)).body).toMatchObject({
      source: { image: "nginx:1.28" },
    });
    // It has a database, and nothing that could have updated it.
    expect((await cli.run(["deployments", "shop/web", reverted.id, "--checked", "--text"])).stdout).toContain(
      "opsifier scripts add shop/web <name>",
    );
  });

  it("tells a person what got worse, once whichever the screen, and what went back", async () => {
    const [newest] = (await documentOf()).items;
    const result = await cli.run(["deployments", "shop/web", "--checked", newest?.id as string, "--text"]);
    expect(result.code).toBe(0);
    const lines = linesOf(result);
    expect(lines[0]).toMatch(/^shop\/web: checked deployment of .+, went back after \d+s$/);
    expect(lines[1]).toBe(
      "Pages that got worse: 1 of 1. Version 2 runs again, with its databases as they were.",
    );
    expect(lines).toContain("Version 3, from version 2: nginx:broken");
    expect(lines.filter((line) => line.startsWith("worse "))).toHaveLength(1);
    expect(result.stdout).toMatch(/worse +\/ +An error where there was none/);
    expect(result.stdout.match(/The page answers with error 500/g)).toHaveLength(1);
    expect(result.stdout).toMatch(/Databases: db\/\w+ \(put back as it was\)/);
    expect(result.stdout).not.toContain("--with-databases");
  });

  it("says what a page could not get, and where one stands whose way back was cut short", async () => {
    const { db } = panel.context.deps;
    const id = (await documentOf()).items[0]?.id as string;
    const row = findCheckedDeploy(db, { projectName: "shop", serviceName: "web" }, id) as CheckedDeployRow;
    const request = (path: string, overrides: Partial<PageProblem> = {}): PageProblem => ({
      level: "warning",
      code: "request-status",
      detail: null,
      url: `https://shop.example${path}`,
      status: 502,
      count: 1,
      ...overrides,
    });
    const [first] = row.record.views;
    if (first?.after == null) {
      throw new Error("Nothing was seen again.");
    }
    const problems = [request("/api/cart"), request("/logo.png", { status: 404 }), request("/api/old")];
    updateCheckedDeploy(db, id, {
      status: "interrupted",
      record: {
        ...row.record,
        views: [
          {
            ...first,
            before: { ...first.before, problems: [request("/api/old")] },
            after: { ...first.after, status: "passed", problems },
            worse: ["failing-requests"],
          },
        ],
      },
    });
    const shown = await cli.run(["deployments", "shop/web", "--checked", id, "--text"]);
    updateCheckedDeploy(db, id, { status: row.status, record: row.record });

    expect(linesOf(shown)[1]).toBe(
      "Pages that got worse: 1 of 1. The panel stopped while it went back, so its version and its databases may not go together. Undo it again to finish.",
    );
    expect(shown.stdout).toContain("What it asks its own site for now fails");
    expect(shown.stdout).toContain("https://shop.example/api/cart");
    // One was not there before either, and the other already failed.
    expect(shown.stdout).not.toContain("logo.png");
    expect(shown.stdout).not.toContain("/api/old");
  });

  it("reads one from before the panel knew what a cache still shows, and an older panel's", async () => {
    const { db } = panel.context.deps;
    const id = (await documentOf()).items[0]?.id as string;
    const row = findCheckedDeploy(db, { projectName: "shop", serviceName: "web" }, id) as CheckedDeployRow;
    const { stillShown: _, ...record } = row.record;
    updateCheckedDeploy(db, id, { status: row.status, record: record as CheckedDeployRow["record"] });
    const answered = await panel.session<CheckedDeployDetail>("GET", `${WEB}/checked-deploys/${id}`);
    expect(answered.body.stillShown).toEqual([]);

    const ask = globalThis.fetch;
    let left = "";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
      const answer = await ask(...args);
      left = (await answer.text()).replaceAll('"stillShown":[],', "");
      return new Response(left, answer);
    });
    const shown = await cli.run(["deployments", "shop/web", "--checked", id, "--text"]);
    vi.restoreAllMocks();
    updateCheckedDeploy(db, id, { status: row.status, record: row.record });

    expect(left).toContain('"stillWorse"');
    expect(left).not.toContain("stillShown");
    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain("Pages that got worse: 1 of 1.");
  });

  it("lists those the panel keeps, the newest first", async () => {
    const list = await cli.run(["deployments", "shop/web", "--checked"]);
    expect(jsonOf(list)).toEqual(await documentOf());
    const rows = linesOf(await cli.run(["deployments", "shop/web", "--checked", "--text"]));
    expect(rows).toHaveLength(3);
    expect(rows[1]).toMatch(/went back +nginx:broken +1\/1/);
    expect(rows[2]).toMatch(/kept +nginx:1\.28 +0\/1/);
  });

  it("starts one and leaves at once when it is told to", async () => {
    const result = await deploy("--check", "--detach");
    expect(result.code).toBe(0);
    const action = jsonOf<ActionEntry>(result);
    expect(action.type).toBe("service.checked-deploy");
    await settled(action.id);
    expect((await documentOf()).items[0]).toMatchObject({ id: action.id, status: "kept" });
  });
});

describe("going back to before the last one", () => {
  const undo = (...argv: string[]) => later(["rollback", "shop/web", "--with-databases", ...argv]);

  it("says what goes back, and what is lost, before anything", async () => {
    const asked = await undo();
    expect(asked.code).toBe(2);
    expect(errorOf(asked).message).toContain("Put back as they were right before it: db.");
    expect(errorOf(asked).message).toContain("--confirm web");
    expect(errorOf(asked).message).not.toContain("stops meanwhile");
    expect((await documentOf()).items[0]?.status).toBe("kept");
  });

  it("says what else stops while the databases go back", async () => {
    await panel.session("POST", "/api/v1/projects/shop/services", { name: "worker" });
    const worker = "/api/v1/projects/shop/services/worker";
    await panel.session("PUT", `${worker}/source`, { image: "nginx:1.28" });
    await panel.session("PUT", `${worker}/environment`, {
      env: "DATABASE_URL=postgres://app@shop_db:5432/app",
    });
    await panel.deploy("shop", "worker");
    // It came since, and what it wrote would go with the databases.
    const tooLate = await undo();
    expect(tooLate.code).toBe(6);
    expect(errorOf(tooLate).message).toContain("something else was deployed since");

    expect((await deploy("--check")).code).toBe(0);
    const asked = await undo();
    expect(errorOf(asked).message).toContain(
      "What works with the same databases stops meanwhile, then starts again: worker.",
    );
  });

  it("takes no version: there is only one it can go back to", async () => {
    const refused = await cli.run(["rollback", "shop/web", "v1", "--with-databases", "--confirm", "web"]);
    expect(refused.code).toBe(2);
    expect(errorOf(refused).message).toContain("it takes no version");
  });

  it("puts the databases and the version back, and has nothing more to undo then", async () => {
    const result = await undo("--confirm", "web", "--wait");
    expect(result.code).toBe(0);
    expect((await documentOf()).items[0]).toMatchObject({
      status: "reverted",
      reason: "asked",
      databases: [{ service: "db", restored: true }],
    });
    const again = await undo("--confirm", "web");
    expect(again.code).toBe(6);
    expect(errorOf(again).code).toBe("checked_deploy_not_revertible");
  });
});

describe("one that nobody could check", () => {
  it("is not said to be gone, and can still be undone", async () => {
    const { docker } = panel.context;
    const update = docker.updateService.bind(docker);
    const closed = { enabled: true, title: "Back soon", subtitle: "", customLogo: null, customCss: "" };
    const updates = vi.spyOn(docker, "updateService").mockImplementationOnce(async (...asked) => {
      expect((await panel.session("PUT", `${WEB}/maintenance`, closed)).status).toBeLessThan(300);
      return update(...asked);
    });
    const result = await deploy("--check", "--tag", "broken");
    updates.mockRestore();
    await panel.session("PUT", `${WEB}/maintenance`, { ...closed, enabled: false });

    expect(result.code).toBe(1);
    expect(errorOf(result).message).toMatch(
      /^The new version of shop\/web stays, but nobody knows whether it holds: /,
    );
    const left = jsonOf<CheckedDeployDetail>(result);
    expect(left).toMatchObject({ status: "interrupted", reason: null, canRevert: true });
    expect(left.detail).toContain("changed meanwhile");
    const back = await later(["rollback", "shop/web", "--with-databases", "--confirm", "web"]);
    expect(back.code, back.stderr).toBe(0);
  });
});
