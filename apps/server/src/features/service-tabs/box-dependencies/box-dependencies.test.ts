import {
  type ActionEntry,
  type BoxDependencies,
  type DependencyProject,
  MAX_DEPENDENCY_PROJECTS,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExecOptions } from "../../../core/docker";
import type { FakeTools } from "../../../core/tools";
import {
  apiErrorOf,
  call,
  createTestContext,
  setupAdmin,
  signInMember,
  TEST_ORIGIN,
  type TestContext,
} from "../../../testing/harness";
import { noteCapacityReading } from "../../project-expiry/capacity";
import { findService, saveServiceSpec } from "../../services/repo";
import { findProjects } from "./projects";

const BOX = "/projects/shop/services/dev";
const DEPENDENCIES = `${BOX}/box/dependencies`;

let context: TestContext;
let admin: string;

const as =
  (cookie: string) =>
  <T = unknown>(path: string, method = "GET", body?: unknown) =>
    call<T>(context.app, `/api/v1${path}`, { method, body, cookie, origin: TEST_ORIGIN });

const api = <T = unknown>(path: string, method = "GET", body?: unknown) => as(admin)<T>(path, method, body);

async function waitForAction(id: string): Promise<ActionEntry & { log: string }> {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const { body } = await api<ActionEntry & { log: string }>(`/actions/${id}`);
    if (body.status !== "queued" && body.status !== "running") {
      return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("The action did not finish");
}

async function run(path: string, body?: unknown): Promise<ActionEntry & { log: string }> {
  const accepted = await api<ActionEntry>(path, "POST", body);
  if (accepted.status !== 202) {
    throw new Error(`POST ${path} answered ${accepted.status}: ${JSON.stringify(accepted.body)}`);
  }
  return waitForAction(accepted.body.id);
}

const state = async (path = DEPENDENCIES) => (await api<BoxDependencies>(path)).body;
const deploy = () => run(`${BOX}/deploy`, {});
const check = () => run(`${DEPENDENCIES}/check`);

const projectIn = (dependencies: BoxDependencies, folder: string): DependencyProject => {
  const project = dependencies.report?.projects.find((candidate) => candidate.folder === folder);
  if (project === undefined) {
    throw new Error(`No project in ${folder}`);
  }
  return project;
};

const packageIn = (project: DependencyProject, name: string) =>
  project.packages.find((candidate) => candidate.name === name);

const WITH_COMPOSER = { php: { version: "8.4", extensions: ["composer"] }, node: { version: "24" } };

beforeEach(async () => {
  context = await createTestContext();
  admin = await setupAdmin(context.app);
  await api("/projects", "POST", { name: "shop" });
  await api("/projects/shop/box", "POST", { name: "dev", preset: null });
  expect((await api(`${BOX}/box/modules`, "PUT", WITH_COMPOSER)).status).toBe(200);
});

afterEach(async () => {
  await context.close();
});

describe("checking the dependencies of a box", () => {
  it("does not start a direct check under memory pressure", async () => {
    await deploy();
    noteCapacityReading(context.deps, {
      at: context.deps.now(),
      memoryPercent: 95,
      cpuPercent: 10,
      diskPercent: 40,
    });
    expect(await check()).toMatchObject({ status: "failed", error: expect.stringContaining("95%") });
  });

  it("asks nothing of a box that does not run, and says why", async () => {
    expect(await state()).toEqual({ unavailable: "not_deployed", report: null, lastUpdate: null });
    const refused = await api(`${DEPENDENCIES}/check`, "POST");
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused).code).toBe("service_not_deployed");

    await deploy();
    expect((await state()).unavailable).toBeNull();
    await run(`${BOX}/stop`);
    expect((await state()).unavailable).toBe("not_running");
    const stopped = await api(`${DEPENDENCIES}/check`, "POST");
    expect(apiErrorOf(stopped).code).toBe("box_not_running");
  });

  it("is only there for a box", async () => {
    await api("/projects/shop/services", "POST", { name: "web" });
    expect((await api("/projects/shop/services/web/box/dependencies")).status).toBe(404);
    expect((await api("/projects/shop/services/web/box/dependencies/check", "POST")).status).toBe(404);
  });

  it("keeps what each project's manager answered, the vulnerable packages first", async () => {
    await deploy();
    const action = await check();

    expect(action).toMatchObject({
      status: "succeeded",
      type: "box.dependencies-check",
      title: "Check the dependencies of shop/dev",
    });
    const after = await state();
    expect(after.report).toMatchObject({ actionId: action.id, projectsOmitted: 0, simulated: true });
    expect(after.report?.projects.map(({ folder, manager }) => [folder, manager])).toEqual([
      [".", "composer"],
      ["theme", "npm"],
    ]);

    const site = projectIn(after, ".");
    expect(site).toMatchObject({ problem: null, advisoriesProblem: null, directCount: 6, omitted: 0 });
    expect(site.packages.map(({ name }) => name)).toEqual([
      "example/image-tools",
      "example/yaml",
      "example/calendar",
      "example/framework",
      "example/http-client",
      "example/mail-bridge",
      "example/testing",
    ]);
    expect(packageIn(site, "example/framework")).toMatchObject({
      constraint: "^10.2",
      current: "10.2.1",
      compatible: "10.3.0",
      latest: "11.0.2",
    });
    expect(site.advisories.map(({ packageName, severity }) => [packageName, severity])).toEqual([
      ["example/image-tools", "high"],
      ["example/yaml", "medium"],
    ]);
    expect(packageIn(projectIn(after, "theme"), "example-parser")).toMatchObject({ direct: false });

    expect(action.log).toContain("Checking the Composer project in the workspace's root");
    expect(action.log).toContain("6 packages have a newer version, 2 known vulnerabilities");
    expect(action.log).toContain("Checking the npm project in theme");
  });

  it("runs once when it is asked for twice before it starts", async () => {
    await deploy();
    // What keeps the checks waiting: a box does one thing at a time.
    (context.deps.tools as FakeTools).buildMs = 100;
    await api(`${BOX}/deploy`, "POST", { force: true });
    const first = await api<ActionEntry>(`${DEPENDENCIES}/check`, "POST");
    const second = await api<ActionEntry>(`${DEPENDENCIES}/check`, "POST");
    expect([first.status, second.status]).toEqual([202, 202]);
    expect(second.body.id).toBe(first.body.id);
    expect((await waitForAction(first.body.id)).status).toBe("succeeded");
  });

  it("says when the box lacks the program a project needs", async () => {
    await api(`${BOX}/box/modules`, "PUT", { php: { version: "8.4", extensions: [] } });
    await deploy();
    expect((await check()).log).toContain("add it to the box's modules");
    expect(projectIn(await state(), ".")).toMatchObject({
      problem: { code: "tool_missing", detail: "" },
      packages: [],
    });
  });

  it("says which Node.js a project asks for when it is not the box's", async () => {
    await deploy();
    const answer = context.docker.execHandler;
    context.docker.execHandler = (options: ExecOptions) => {
      const [, , , , , program, file] = options.command;
      return program === "cat" && file === "package.json"
        ? { output: JSON.stringify({ name: "theme", engines: { node: ">=99" } }), exitCode: 0 }
        : answer?.(options);
    };
    expect((await check()).log).toContain("This project asks for Node.js >=99, and this box has 24.");
    const after = await state();
    expect(projectIn(after, "theme").nodeMismatch).toMatchObject({ wanted: ">=99", available: null });
    expect(projectIn(after, ".").nodeMismatch).toBeNull();
  });

  it("reads what an earlier version of the panel kept, which looked at less", async () => {
    await deploy();
    await check();
    await run(`${DEPENDENCIES}/update`, {
      folder: ".",
      manager: "composer",
      packages: [{ name: "example/image-tools" }],
    });
    const now = await state();
    const older = (value: unknown) =>
      JSON.stringify(value, (key, entry) =>
        key === "nodeMismatch" || key === "brokenPatches" ? undefined : entry,
      );
    context.deps.db.$client
      .prepare("update box_dependency_reports set report = ?, last_update = ?")
      .run(older(now.report), older(now.lastUpdate));
    expect(await state()).toEqual(now);
  });

  it("stays with the box when it is renamed", async () => {
    await deploy();
    await check();
    const before = (await state()).report;
    await run(`${BOX}/stop`);
    const renamed = await api(`${BOX}/rename`, "POST", { projectName: "shop", name: "next" });
    expect(renamed.status).toBe(200);
    expect((await state("/projects/shop/services/next/box/dependencies")).report).toEqual(before);
  });
});

describe("updating the dependencies of a box", () => {
  const update = (packages: Array<{ name: string; to?: string }>, rest: object = {}) => ({
    folder: ".",
    manager: "composer",
    packages,
    ...rest,
  });

  beforeEach(async () => {
    await deploy();
  });

  it("updates each package on its own, says why one was refused, and checks again", async () => {
    await check();
    const action = await run(
      `${DEPENDENCIES}/update`,
      update([
        { name: "example/calendar" },
        { name: "example/image-tools" },
        { name: "example/framework", to: "latest" },
      ]),
    );

    expect(action).toMatchObject({
      status: "succeeded",
      type: "box.dependencies-update",
      title: "Update 3 packages in shop/dev",
    });
    const after = await state();
    expect(after.lastUpdate).toMatchObject({ actionId: action.id, folder: ".", manager: "composer" });
    expect(after.lastUpdate?.results).toEqual([
      {
        name: "example/calendar",
        from: "2.0.1",
        wanted: "2.1.0",
        to: "2.0.1",
        outcome: "failed",
        reason: expect.stringContaining("example/calendar 2.1.0 requires ext-gmp *"),
        brokenPatches: [],
      },
      {
        name: "example/image-tools",
        from: "1.4.2",
        wanted: "1.4.3",
        to: "1.4.3",
        outcome: "updated",
        reason: null,
        brokenPatches: [],
      },
      {
        name: "example/framework",
        from: "10.2.1",
        wanted: "11.0.2",
        to: "11.0.2",
        outcome: "updated",
        reason: null,
        brokenPatches: [],
      },
    ]);

    // The report is the one that follows the update, so the tab never offers what was just done.
    expect(after.report?.actionId).toBe(action.id);
    const site = projectIn(after, ".");
    expect(packageIn(site, "example/image-tools")).toBeUndefined();
    expect(packageIn(site, "example/framework")).toBeUndefined();
    expect(packageIn(site, "example/calendar")).toMatchObject({ compatible: "2.1.0" });
    expect(site.advisories.map(({ packageName }) => packageName)).toEqual(["example/yaml"]);
    expect(action.log).toContain("example/framework 10.2.1 → 11.0.2");
    expect(action.log).toContain("example/calendar refused, at 2.0.1");
  });

  it("works on the project of another folder, with its own manager", async () => {
    await check();
    await run(
      `${DEPENDENCIES}/update`,
      update([{ name: "example-bundler", to: "latest" }, { name: "example-parser" }], {
        folder: "theme",
        manager: "npm",
      }),
    );
    expect((await state()).lastUpdate?.results.map(({ name, to }) => [name, to])).toEqual([
      ["example-bundler", "6.0.0"],
      ["example-parser", "1.0.5"],
    ]);
  });

  it("puts back an update that would lose a change the project makes to the package, unless told to", async () => {
    await check();
    const slider = (rest: object) =>
      run(
        `${DEPENDENCIES}/update`,
        update([{ name: "example-slider" }], { folder: "theme", manager: "npm", ...rest }),
      );
    const patch = "patches/example-slider+2.1.0.patch";
    const result = { name: "example-slider", from: "2.1.0", wanted: "2.1.4", brokenPatches: [patch] };

    expect((await slider({})).status).toBe("failed");
    const after = await state();
    expect(after.lastUpdate?.results).toEqual([
      {
        ...result,
        to: "2.1.0",
        outcome: "failed",
        reason: `${patch} no longer applies after this update, so the change it makes to a package would be lost.`,
      },
    ]);
    expect(packageIn(projectIn(after, "theme"), "example-slider")).toMatchObject({ compatible: "2.1.4" });

    const kept = await slider({ allowBrokenPatches: true });
    expect(kept.status).toBe("succeeded");
    expect(kept.log).toContain(`example-slider 2.1.0 → 2.1.4, without ${patch}`);
    expect((await state()).lastUpdate?.results).toEqual([
      { ...result, to: "2.1.4", outcome: "updated", reason: null },
    ]);
  });

  it("fails when nothing could be updated, and still keeps each reason", async () => {
    await check();
    const action = await run(`${DEPENDENCIES}/update`, update([{ name: "example/calendar" }]));
    expect(action.status).toBe("failed");
    expect(action.error).toContain("example/calendar could not be updated.");
    expect((await state()).lastUpdate?.results).toHaveLength(1);
  });

  it("only updates what the last check offered", async () => {
    const unchecked = await api(`${DEPENDENCIES}/update`, "POST", update([{ name: "example/framework" }]));
    expect(unchecked.status).toBe(409);
    expect(apiErrorOf(unchecked).code).toBe("dependencies_not_checked");

    await check();
    for (const [name, to] of [
      ["example/nothing", "compatible"],
      // It is already at the newest version its project allows.
      ["example/testing", "compatible"],
      ["example/http-client", "latest"],
    ]) {
      const refused = await api(
        `${DEPENDENCIES}/update`,
        "POST",
        update([{ name: "example/framework" }, { name: name as string, to }]),
      );
      expect(refused.status).toBe(400);
      expect(apiErrorOf(refused)).toMatchObject({
        code: "no_such_update",
        fields: { "packages.1.name": "The last check found no such update" },
      });
    }
  });

  it.each([
    ["an option in place of a name", { packages: [{ name: "--working-dir=/" }] }],
    ["a package asked for twice", { packages: [{ name: "example/yaml" }, { name: "example/yaml" }] }],
    ["nothing at all", { packages: [] }],
    ["a folder outside the workspace", { folder: "../other" }],
    ["a manager nobody heard of", { manager: "cargo" }],
  ])("refuses %s", async (_what, changes) => {
    await check();
    const refused = await api(`${DEPENDENCIES}/update`, "POST", {
      ...update([{ name: "example/yaml" }]),
      ...changes,
    });
    expect(refused.status).toBe(400);
  });
});

describe("who can", () => {
  beforeEach(async () => {
    await deploy();
    await check();
  });

  it("lets a viewer read the last report, and change nothing", async () => {
    const viewer = as(
      await signInMember(context.app, admin, "v@example.com", [{ project: "shop", role: "viewer" }]),
    );
    const read = await viewer<BoxDependencies>(DEPENDENCIES);
    expect(read.status).toBe(200);
    expect(read.body.report?.projects).toHaveLength(2);
    expect((await viewer(`${DEPENDENCIES}/check`, "POST")).status).toBe(403);
    expect(
      (
        await viewer(`${DEPENDENCIES}/update`, "POST", {
          folder: ".",
          manager: "composer",
          packages: [{ name: "example/yaml" }],
        })
      ).status,
    ).toBe(403);
  });

  it("leaves a box that reaches the server to administrators", async () => {
    const operator = as(
      await signInMember(context.app, admin, "o@example.com", [{ project: "shop", role: "operator" }]),
    );
    const allowed = await operator<ActionEntry>(`${DEPENDENCIES}/check`, "POST");
    expect(allowed.status).toBe(202);
    await waitForAction(allowed.body.id);

    const record = findService(context.deps.db, "shop", "dev");
    if (record === undefined) {
      throw new Error("No box");
    }
    saveServiceSpec(
      context.deps.db,
      "shop",
      "dev",
      {
        ...record.spec,
        mounts: [
          ...record.spec.mounts,
          { type: "bind", hostPath: "/srv/shared", mountPath: "/shared", acknowledgeRisk: true },
        ],
      },
      new Date(context.deps.now()),
    );
    const refused = await operator(`${DEPENDENCIES}/check`, "POST");
    expect(refused.status).toBe(403);
    expect(apiErrorOf(refused).code).toBe("service_reaches_server");
    expect((await check()).status).toBe("succeeded");
  });
});

describe("finding the projects of a workspace", () => {
  /** A workspace that has these files, and the programs to read them with. */
  function workspaceWith(
    files: Readonly<Record<string, string>>,
    { programs = ["composer", "npm"], installed = [] }: { programs?: string[]; installed?: string[] } = {},
  ): string[][] {
    const commands: string[][] = [];
    context.docker.execHandler = ({ command }: ExecOptions) => {
      const [, , , , directory = "", ...rest] = command;
      commands.push(rest);
      const folder = directory.slice("/workspace/".length);
      if (rest[0] === "find") {
        return {
          output: Object.keys(files)
            .map((path) => `./${path}\0`)
            .join(""),
          exitCode: 0,
        };
      }
      if (rest[0] === "cat") {
        const content = files[folder === "" ? (rest[1] ?? "") : `${folder}/${rest[1]}`];
        return { output: content ?? "", exitCode: content === undefined ? 1 : 0 };
      }
      if (rest[0] === "composer") {
        const list = installed.map((path) => ({ name: path, path: `/workspace/${path}` }));
        return { output: JSON.stringify({ installed: list }), exitCode: 0 };
      }
      return { output: `${programs.join("\n")}\n`, exitCode: 0 };
    };
    return commands;
  }

  const found = async () => {
    const { projects, unreadable } = await findProjects(
      context.deps,
      { projectName: "shop", serviceName: "dev" },
      new AbortController().signal,
    );
    return {
      unreadable,
      projects: projects.map(({ folder, manager, lock, available }) => [folder, manager.id, lock, available]),
    };
  };

  beforeEach(async () => {
    await deploy();
  });

  it("takes a folder with both a manifest and its lock file, the shallowest first", async () => {
    workspaceWith({
      "web/themes/shop/package.json": "{}",
      "web/themes/shop/package-lock.json": "{}",
      "tools/composer.json": "{}",
      "composer.json": "{}",
      "composer.lock": "{}",
      "package.json": "{}",
      "npm-shrinkwrap.json": "{}",
      "docs/package.json": "{}",
      "old/yarn.lock": "",
    });
    expect((await found()).projects).toEqual([
      [".", "composer", "composer.lock", true],
      [".", "npm", "npm-shrinkwrap.json", true],
      ["web/themes/shop", "npm", "package-lock.json", true],
    ]);
  });

  it("leaves out what Composer installed next to the site's own code, lock files and all", async () => {
    workspaceWith(
      {
        "composer.json": "{}",
        "composer.lock": "{}",
        "web/core/package.json": "{}",
        "web/core/yarn.lock": "",
        "web/modules/contrib/editor/js/package.json": "{}",
        "web/modules/contrib/editor/js/package-lock.json": "{}",
        "web/modules/custom/shop/package.json": "{}",
        "web/modules/custom/shop/package-lock.json": "{}",
      },
      { installed: ["web/core", "web/modules/contrib/editor", "vendor/acme/kit"] },
    );
    expect((await found()).projects).toEqual([
      [".", "composer", "composer.lock", true],
      ["web/modules/custom/shop", "npm", "package-lock.json", true],
    ]);
  });

  it("asks Composer where its packages are only when another project could be one of them", async () => {
    const commands = workspaceWith({ "composer.json": "{}", "composer.lock": "{}" });
    await found();
    expect(commands.filter(([program]) => program === "composer")).toEqual([]);
  });

  it.each([
    ["its packageManager", '{"packageManager":"pnpm@10.11.1+sha512.abc"}', ["npm", "yarn", "pnpm"], "pnpm"],
    ["the one the box has", "{}", ["npm"], "npm"],
    ["the most deliberate one", "{}", ["npm", "yarn", "pnpm"], "pnpm"],
  ])("settles between several lock files by %s", async (_what, manifest, programs, expected) => {
    workspaceWith(
      { "package.json": manifest, "package-lock.json": "{}", "yarn.lock": "", "pnpm-lock.yaml": "" },
      { programs },
    );
    expect((await found()).projects.map(([, manager]) => manager)).toEqual([expected]);
  });

  it("counts the folders it can't name to a command in place of trying to", async () => {
    workspaceWith({
      "package.json": "{}",
      "package-lock.json": "{}",
      "a\nb/package.json": "{}",
      "a\nb/package-lock.json": "{}",
    });
    expect(await found()).toEqual({ unreadable: 1, projects: [[".", "npm", "package-lock.json", true]] });
  });

  it("reads so many projects, and says how many more there are", async () => {
    const extra = 3;
    const folders = Array.from(
      { length: MAX_DEPENDENCY_PROJECTS + extra },
      (_, index) => `app-${index + 10}`,
    );
    workspaceWith(
      Object.fromEntries(
        folders.flatMap((folder) => [
          [`${folder}/package.json`, "{}"],
          [`${folder}/package-lock.json`, "{}"],
        ]),
      ),
      { programs: [] },
    );
    const action = await check();
    const { report } = await state();
    expect(report?.projects).toHaveLength(MAX_DEPENDENCY_PROJECTS);
    expect(report?.projectsOmitted).toBe(extra);
    expect(action.log).toContain("3 more projects were found and not checked");
  });

  it("says so when there is nothing to check", async () => {
    workspaceWith({ "index.html": "" });
    expect((await check()).log).toContain("No project with a lock file was found in the workspace");
    expect((await state()).report?.projects).toEqual([]);
  });

  it("fails when the workspace can't be read, and keeps the report there was", async () => {
    context.docker.execHandler = () => ({ output: "", exitCode: 1 });
    const action = await check();
    expect(action.status).toBe("failed");
    expect(action.error).toContain("The workspace could not be read");
    expect((await state()).report).toBeNull();
  });
});
