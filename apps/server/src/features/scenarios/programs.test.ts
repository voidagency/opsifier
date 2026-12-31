import {
  type ActionEntry,
  panelProfile,
  pipelineRefusalActionType,
  type ScenarioRun,
  startScenario,
} from "@opsifier/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { securityNews } from "../../core/db/schema";
import { createTestContext, setupAdmin, type TestContext } from "../../testing/harness";
import { listActions } from "../actions/repo";
import * as auditor from "../dependency-watch/runner";
import { track } from "../dependency-watch/service";
import * as branchSource from "../dependency-watch/source";
import { Callers, refusalOf, type Send } from "../pipeline/testing";
import { refreshManifest, saveProfile } from "../project-profile/routes";
import { findService } from "../services/repo";
import { drive } from "./driver";
import { getRun, tick } from "./engine";
import { feature } from "./routes";

// Each of these makes a box and goes through what an execution does in it.
vi.setConfig({ testTimeout: 40_000 });

/** An execution the command line asks for, in a box that somebody puts in production while it waits. */

const BOX = "/projects/shop/services/box";
const HOUR = 60 * 60 * 1000;

let context: TestContext;
let panel: Callers;

beforeEach(async () => {
  context = await createTestContext();
  await feature.shutdown?.(context.deps);
  panel = new Callers(context.app, await setupAdmin(context.app));
  await panel.must("POST", "/projects", { name: "shop" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await context.close();
});

/** A project whose sheet allows executions on its one branch, each of them once somebody approved it. */
async function withProfile(): Promise<string> {
  const { deps } = context;
  const roots = [{ directory: ".", manager: "composer" as const }];
  const branch = track(deps, "shop", {
    provider: "github",
    repository: "example/shop",
    branch: "main",
    role: "staging",
    roots,
    expiresAt: new Date(deps.now() + 24 * HOUR).toISOString(),
  });
  saveProfile(
    deps,
    "shop",
    panelProfile.parse({
      autonomy: "approval",
      decidedOn: "2024-01-01",
      decisionSource: "Operations",
      approvers: { role: "admin", userIds: [] },
      windows: [],
      blackouts: [],
      targets: [{ role: "staging", origin: "https://example.org", hosting: "other", accessRef: "staging" }],
      branches: [branch.id],
      trackerProjects: [],
      supervisor: "Ops",
      host: "Provider",
      cdn: null,
      hazards: [],
    }),
  );
  await refreshManifest(deps, "shop", branch.id, undefined, async (url) =>
    Response.json(
      String(url).includes("branches/")
        ? { commit: { sha: "a".repeat(40) } }
        : {
            version: 1,
            roots,
            tests: ["composer test"],
            checks: { pages: [{ path: "/" }] },
            build: { kind: "docker", dockerfile: "Dockerfile", tag: "release" },
            minimum: [],
          },
    ),
  );
  return branch.id;
}

async function withBox(commit: string): Promise<void> {
  await panel.must("POST", "/projects/shop/box", { name: "box", preset: null });
  await panel.must("PUT", `${BOX}/box/modules`, {
    php: { version: "8.4", extensions: ["composer"] },
    node: { version: "24" },
  });
  await panel.done(`${BOX}/deploy`, {});
  vi.spyOn(branchSource, "readBranch").mockResolvedValue({
    commit,
    pairs: [{ root: { directory: ".", manager: "composer" }, manifest: "{}", lock: "{}" }],
  });
  vi.spyOn(auditor, "auditPair").mockResolvedValue({
    packages: [],
    findings: [],
    databaseAt: new Date(context.deps.now()).toISOString(),
  });
  const { docker } = context;
  const previous = docker.execHandler;
  docker.execHandler = (options) =>
    options.command[5] === "git"
      ? { exitCode: 0, output: options.command[6] === "rev-parse" ? `${commit}\n` : "" }
      : previous?.(options);
}

async function started(send: Send): Promise<ScenarioRun> {
  const branchId = await withProfile();
  const { status, body: run } = await send<ScenarioRun>(
    "POST",
    "/projects/shop/executions",
    startScenario.parse({
      key: "release-1",
      service: "box",
      kind: "security-fix-composer",
      branchId,
      advisory: "DEMO-2026-0101",
      approvalHours: 1,
      update: {
        folder: ".",
        manager: "composer",
        packages: [{ name: "example/image-tools", to: "exact", version: "1.4.3" }],
      },
    }),
  );
  expect(status, JSON.stringify(run)).toBe(202);
  await withBox(run.commit);
  return run;
}

const reaches = (run: ScenarioRun, state: ScenarioRun["state"]) =>
  vi.waitFor(
    async () => {
      await tick(context.deps, drive);
      expect(getRun(context.deps, "shop", run.id).state).toBe(state);
    },
    { timeout: 10_000, interval: 20 },
  );

it("stops nothing in production for it, and leaves that to whoever goes on with it", async () => {
  const terminal = await panel.commandLine();
  const run = await started(terminal);
  const isStopped = () => findService(context.deps.db, "shop", "box")?.spec.stopped;
  await reaches(run, "waiting");

  await panel.declare("box", "production");
  expect(await refusalOf(terminal("POST", `${BOX}/stop`))).toEqual([403, "browser_required"]);
  // Nobody approves it in time, so it winds up what it had begun: the box is not the panel's to stop for it.
  context.advance(HOUR + 1);
  await reaches(run, "review");
  expect(isStopped()).toBe(false);
  expect(listActions(context.deps.db, { limit: 10, types: ["service.stop"] }).rows).toEqual([]);
  // Told in the name of the person whose command line it was, who asked once and whom the panel goes on for since.
  expect(await panel.activity(pipelineRefusalActionType)).toMatchObject(
    Array(2).fill({ title: "Refuse to change shop/box", origin: "session", actorEmail: "admin@example.com" }),
  );

  await panel.must("POST", `/projects/shop/executions/${run.id}/control`, { mode: "resume" });
  await reaches(run, "failed");
  expect(isStopped()).toBe(true);
  expect(await panel.activity("service.stop")).toMatchObject([
    { origin: "system", actorEmail: null, status: "succeeded" } satisfies Partial<ActionEntry>,
  ]);
});

it("goes on as the panel's own work, whose failures are told to people", async () => {
  const run = await started(panel.person);
  const { docker } = context;
  const previous = docker.execHandler;
  docker.execHandler = (options) => {
    if (options.command[5] === "git") {
      return previous?.(options);
    }
    throw new Error("the box doesn't answer");
  };
  await reaches(run, "failed");
  expect(await panel.activity("box.dependencies-check")).toMatchObject([
    { origin: "system", actorEmail: null, status: "failed" } satisfies Partial<ActionEntry>,
  ]);
  const news = context.deps.db.select().from(securityNews).all();
  expect(news).toMatchObject([{ kind: "check_failed" }]);
});
