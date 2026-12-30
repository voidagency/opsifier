import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ActionEntry,
  BackupsDocument,
  CheckedDeploy,
  CheckedDeployDetail,
  CheckedDeployInternals,
  CheckedDeployRecord,
  CheckedDeploysDocument,
  DeploymentPage,
  DomainList,
  PageProblem,
  ReleaseList,
  ScriptRunPage,
} from "@opsifier/contract";
import { defaultSiteTestSettings } from "@opsifier/contract";
import { nanoid } from "nanoid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DockerDriverError, type ExecOptions, FakeDriver, type ServiceInfo } from "../../../core/docker";
import type { FakeTools, ToolRequest } from "../../../core/tools";
import {
  apiErrorOf,
  call,
  createTestContext,
  setupAdmin,
  signInMember,
  TEST_ORIGIN,
  type TestContext,
} from "../../../testing/harness";
import { insertRestore, listRestores } from "../../backups/repo";
import { type FakeEngine, type FakeEngineOptions, fakeEngine, noteRestore } from "../../backups/testing";
import { scriptExec } from "../../databases/testing";
import { surveyProject } from "../../project-move/source";
import { PROXY_SERVICE } from "../../projects/network";
import { findService, type ServiceRecord, saveServiceSpec } from "../../services/repo";
import { insertRun } from "../scripts/repo";
import { testLane, urgentLane } from "../site-tests/container";
import { databaseWords } from "./names";
import {
  type CheckedDeployRow,
  findCheckedDeploy,
  insertCheckedDeploy,
  interruptLeftOver,
  readCheckedSettings,
  updateCheckedDeploy,
} from "./repo";
import { withTag } from "./service";

const WEB = "/projects/shop/services/web";
const DB = "/projects/shop/services/db";
const WORKER = "/projects/shop/services/worker";
const OLD = "nginx:1.26";
const NEW = "nginx:1.27";
const BROKEN = "nginx:broken";

let context: TestContext;
let admin: string;

type Finished = ActionEntry & { log: string };

const as =
  (cookie: string) =>
  <T = unknown>(path: string, method = "GET", body?: unknown) =>
    call<T>(context.app, `/api/v1${path}`, { method, body, cookie, origin: TEST_ORIGIN });
const api = <T = unknown>(path: string, method = "GET", body?: unknown) => as(admin)<T>(path, method, body);

async function until(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    if (await condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function waitFor(id: string): Promise<Finished> {
  let action = (await api<Finished>(`/actions/${id}`)).body;
  await until(async () => {
    action = (await api<Finished>(`/actions/${id}`)).body;
    return action.status !== "queued" && action.status !== "running";
  }, "the Action to finish");
  return action;
}

async function run(path: string, body?: unknown): Promise<Finished> {
  const accepted = await api<ActionEntry>(path, "POST", body);
  if (accepted.status !== 202) {
    throw new Error(`POST ${path} answered ${accepted.status}: ${JSON.stringify(accepted.body)}`);
  }
  return waitFor(accepted.body.id);
}

const setImage = (image: string) => api(`${WEB}/source`, "PUT", { image });
const deploy = async () => expect((await run(`${WEB}/deploy`)).status).toBe("succeeded");
const start = (body: unknown = {}) => api<ActionEntry>(`${WEB}/checked-deploys`, "POST", body);
const check = (body: unknown = {}) => run(`${WEB}/checked-deploys`, body);
const state = async () => (await api<CheckedDeploysDocument>(`${WEB}/checked-deploys`)).body;
const newest = async () => (await state()).items[0] as CheckedDeploy;
const detailOf = async (id: string) => (await api<CheckedDeployDetail>(`${WEB}/checked-deploys/${id}`)).body;
const revert = (id: string, confirm = "web") =>
  api<ActionEntry>(`${WEB}/checked-deploys/${id}/revert`, "POST", { confirm });
const settings = (body: unknown, path = WEB) => api(`${path}/checked-deploys/settings`, "PUT", body);
const refusal = async (answer: Promise<{ status: number; body: unknown }>) => {
  const result = await answer;
  return { status: result.status, code: apiErrorOf(result as never).code };
};

const savedImage = () => {
  const source = findService(context.deps.db, "shop", "web")?.spec.source;
  return source?.type === "image" ? source.image : null;
};
const swarm = (name = "shop_web") => context.docker.inspectService(name);
const statusOf = async (path = WEB) => (await api<{ status: string }>(path)).body.status;
const rowOf = (id: string) =>
  findCheckedDeploy(context.deps.db, { projectName: "shop", serviceName: "web" }, id) as CheckedDeployRow;
const container = async () => (await swarm())?.spec.TaskTemplate.ContainerSpec.Image;
/** What runs, by the name it was asked for: a version that was put back goes by its image's own id. */
const runs = async (image: string) => {
  const wanted = await context.docker.inspectImage(image);
  return [wanted?.id, wanted?.digests[0]].includes(await container());
};
/** Docker can't put the version from before in place any more. */
async function refuseOldVersion(): Promise<void> {
  const update = context.docker.updateService.bind(context.docker);
  const old = await context.docker.inspectImage(OLD);
  vi.spyOn(context.docker, "updateService").mockImplementation(async (name, spec, options) => {
    if (spec.TaskTemplate.ContainerSpec.Image === old?.id) {
      throw new DockerDriverError("no space left on device", 500);
    }
    return update(name, spec, options);
  });
}
/** The version that runs: one that was put back is a new one, which says which one it is again. */
const activeVersion = async () => {
  const active = (await api<ReleaseList>(`${WEB}/releases`)).body.items.find((release) => release.active);
  return active?.rollbackOf ?? active?.number;
};

const addScript = (name: string, script: string, runAfterDeploy = true) =>
  api(`${WEB}/scripts`, "POST", { name, script, runAfterDeploy });
const scriptRuns = async () => (await api<ScriptRunPage>(`${WEB}/script-runs`)).body.items;

const tools = () => context.deps.tools as FakeTools;
/** What answers for the tools of the server, when it is not a look at the pages. */
let simulated: FakeTools["handler"];
const isLook = ({ command, args }: ToolRequest) => command === "docker" && args.includes("--entrypoint=node");
const looks = () => tools().calls.filter(isLook).length;

/** The folder of the panel that a test's container sees at `path`. */
const folderOf = ({ args }: ToolRequest, path: string): string =>
  args
    .find((arg) => arg.startsWith("--mount=") && arg.includes(`"target=${path}"`))
    ?.match(/"source=([^"]*)"/)?.[1] as string;

interface Shown {
  path?: string;
  status?: number;
  words?: number | null;
  url?: string;
  problems?: Partial<PageProblem>[];
}

/** What the browser was given for the look under way. */
const askedOf = (request: ToolRequest): { paths: string[]; settleMs: number } =>
  JSON.parse(readFileSync(join(folderOf(request, "/input"), "input.json"), "utf8"));

/** What the browser finds at its nth look, from 1. Whatever is left out is the simulation's own. */
function show(answer: (look: number) => Shown[] | Promise<void> | undefined): void {
  tools().handler = async (request) => {
    if (!isLook(request)) {
      return simulated?.(request);
    }
    const pages = await answer(looks());
    if (pages !== undefined) {
      const found = pages.flatMap(({ path = "/", status = 200, words = 200, url, problems = [] }) =>
        ["desktop", "phone"].map((device) => ({
          path,
          device,
          url: url ?? `https://shop.example${path}`,
          title: "Shop",
          httpStatus: status,
          words,
          durationMs: 400,
          problems: [
            ...(status < 400 ? [] : [{ level: "error", code: "http-status", status }]),
            ...problems,
          ].map((one) => ({ detail: null, url: null, status: null, count: 1, ...one })),
          screenshot: null,
        })),
      );
      writeFileSync(
        join(folderOf(request, "/output"), "results.json"),
        JSON.stringify({ version: 1, notes: [], links: [], pages: found }),
      );
    }
    return { exitCode: 0, tail: [] };
  };
}

/** The database answers for itself, and the scripts of the site run as they would without it. */
function pretend(options: FakeEngineOptions): FakeEngine {
  const fake = fakeEngine(context, options);
  const exec = vi.mocked(context.docker.execAttach);
  const database = exec.getMockImplementation() as (
    options: ExecOptions,
  ) => ReturnType<FakeDriver["execAttach"]>;
  exec.mockImplementation((asked) => {
    // A copy goes by the moment it was taken, and no two are taken at the same one.
    context.advance(1);
    return asked.service.startsWith("shop_db")
      ? database(asked)
      : FakeDriver.prototype.execAttach.call(context.docker, asked);
  });
  return fake;
}

beforeEach(async () => {
  context = await createTestContext();
  simulated = tools().handler;
  admin = await setupAdmin(context.app);
  await api("/projects", "POST", { name: "shop" });
  await api("/projects/shop/services", "POST", { name: "web" });
  await setImage(OLD);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await context.close();
});

describe("a checked deployment", () => {
  it("keeps a version whose pages hold, and saves the tag it was asked for", async () => {
    await deploy();
    const action = await check({ tag: "1.27" });

    expect(action.status).toBe("succeeded");
    expect(action.type).toBe("service.checked-deploy");
    expect(action.title).toBe("Deploy shop/web at 1.27 and check it");
    expect(await runs(NEW)).toBe(true);
    expect(savedImage()).toBe(NEW);
    expect(await newest()).toMatchObject({
      id: action.id,
      status: "kept",
      reason: null,
      detail: null,
      tag: "1.27",
      image: NEW,
      previousRelease: 1,
      release: 2,
      pages: { compared: 1, worse: 0 },
      databases: [],
      scripts: [],
      canRevert: true,
      simulated: true,
    });
    expect((await newest()).finishedAt).not.toBeNull();
  });

  it("goes back by itself when a page got worse, and leaves the saved image alone", async () => {
    await deploy();
    const action = await check({ tag: "broken" });

    expect(action.status).toBe("failed");
    expect(action.error).toBe("1 of 1 page got worse: /. Version 1 runs again.");
    expect(await runs(OLD)).toBe(true);
    expect(savedImage()).toBe(OLD);
    expect(await activeVersion()).toBe(1);
    expect(await newest()).toMatchObject({
      status: "reverted",
      reason: "worse",
      tag: "broken",
      image: BROKEN,
      release: 2,
      pages: { compared: 1, worse: 1 },
      canRevert: false,
    });
    const { views, stillWorse } = await detailOf(action.id);
    expect(stillWorse).toEqual([]);
    expect(
      views.map(({ path, device, worse, before, after }) => [
        path,
        device,
        worse,
        before.httpStatus,
        after?.httpStatus,
      ]),
    ).toEqual([
      ["/", "desktop", ["broken", "emptied"], 200, 500],
      ["/", "phone", ["broken", "emptied"], 200, 500],
    ]);
  });

  it("says of its Action what it put in place, not what it went back to", async () => {
    await deploy();
    await check({ tag: "broken" });
    const { items } = (await api<DeploymentPage>(`${WEB}/deployments`)).body;
    expect(items[0]?.deployment).toMatchObject({ image: BROKEN, release: 2, rollbackOf: null });
  });

  it("deploys what is saved when it is asked for nothing else", async () => {
    await deploy();
    await setImage(NEW);
    expect((await check()).status).toBe("succeeded");
    expect(await newest()).toMatchObject({ status: "kept", tag: null, image: NEW, release: 2 });
    expect(savedImage()).toBe(NEW);
  });

  it("looks a second time at a page that got worse before it undoes anything", async () => {
    await deploy();
    show((look) => (look === 2 ? [{ status: 502 }] : [{}]));
    const action = await check({ tag: "1.27" });

    expect(action.status).toBe("succeeded");
    expect(action.log).toContain("Looking once more at /, to be sure");
    expect(looks()).toBe(3);
    expect(await newest()).toMatchObject({ status: "kept", pages: { compared: 1, worse: 0 } });
  });

  it("looks at the pages it saw first, even when others are chosen meanwhile", async () => {
    await deploy();
    show((look) => {
      if (look === 1) {
        const own = { ...defaultSiteTestSettings, paths: ["/elsewhere"] };
        return api(`${WEB}/tests/settings`, "PUT", own).then(() => undefined);
      }
      return undefined;
    });
    expect((await check({ tag: "1.27" })).status).toBe("succeeded");
    expect(await newest()).toMatchObject({ status: "kept", pages: { compared: 1, worse: 0 } });
  });

  it("changes nothing when no page was there to compare with", async () => {
    await setImage(BROKEN);
    await deploy();
    const before = await swarm();
    const action = await check({ tag: "1.27" });

    expect(action.status).toBe("failed");
    expect(action.error).toContain("No page of its site could be seen before the deployment");
    expect(action.error).toContain("Nothing was changed.");
    expect((await swarm())?.version).toBe(before?.version);
    expect(savedImage()).toBe(BROKEN);
    expect(await newest()).toMatchObject({
      status: "failed",
      reason: "no-page-before",
      release: null,
      canRevert: false,
    });
  });

  it("goes back when nobody could look at the pages again", async () => {
    await deploy();
    show((look) => (look === 1 || look > 3 ? [{}] : []));
    const action = await check({ tag: "1.27" });

    expect(action.status).toBe("failed");
    expect(action.error).toContain("Its pages could not be opened again once the new version was in place.");
    expect(await newest()).toMatchObject({ status: "reverted", reason: "pages-unreadable" });
    expect(await runs(OLD)).toBe(true);
  });

  it("goes back when nobody could read them, though nothing said why", async () => {
    await deploy();
    show((look) => (look === 1 || look > 3 ? [{}] : [{ words: null }]));
    expect((await check({ tag: "1.27" })).status).toBe("failed");
    expect(await newest()).toMatchObject({ status: "reverted", reason: "pages-unreadable" });
  });

  it("goes back when what its pages ask its own sites for fails", async () => {
    await deploy();
    const { address } = await state();
    const failing = {
      code: "request-status",
      level: "warning",
      status: 502,
      url: `${address}/api/cart`,
    } as const;
    show((look) => (look === 1 || look > 3 ? [{}] : [{ problems: [failing] }]));
    const action = await check({ tag: "1.27" });
    expect(action.error).toBe("1 of 1 page got worse: /. Version 1 runs again.");
    const { views } = await detailOf(action.id);
    expect(views.map(({ worse }) => worse)).toEqual([["failing-requests"], ["failing-requests"]]);
  });

  it("gives the new version the time to be ready, and waits on a page that was there", async () => {
    await deploy();
    const own = { ...defaultSiteTestSettings, paths: ["/gone", "/"] };
    expect((await api(`${WEB}/tests/settings`, "PUT", own)).status).toBe(200);
    const asked: { paths: string[]; settleMs: number }[] = [];
    show((look) => {
      asked.push(askedOf(tools().calls.filter(isLook).at(-1) as ToolRequest));
      return [{ path: "/gone", status: 404 }, { status: look === 1 ? 200 : 500 }];
    });
    await check({ tag: "1.27" });
    expect(asked).toEqual([
      expect.objectContaining({ paths: ["/gone", "/"], settleMs: 0 }),
      expect.objectContaining({ paths: ["/", "/gone"], settleMs: 180_000 }),
      expect.objectContaining({ paths: ["/"], settleMs: 45_000 }),
      expect.objectContaining({ paths: ["/", "/gone"], settleMs: 180_000 }),
    ]);
  });

  it("waits for no other test once the new version is in place", async () => {
    await deploy();
    let release = () => {};
    show((look) => {
      if (look === 1) {
        // A suite that takes the panel's browser as soon as the first look is over, for as long as it likes.
        void testLane(context.deps).run(
          new AbortController().signal,
          () => {},
          () =>
            new Promise<void>((resolve) => {
              release = resolve;
            }),
        );
      }
      return undefined;
    });
    expect((await check({ tag: "1.27" })).status).toBe("succeeded");
    release();
  });

  describe("while the new version has not started", () => {
    /** Asks the proxy whether something listens, once the pages were seen for the first time. */
    async function proxyThatSays(listens: (asked: number) => boolean): Promise<void> {
      await context.docker.createService({
        Name: PROXY_SERVICE,
        TaskTemplate: { ContainerSpec: { Image: "traefik:3" } },
      });
      let asked = 0;
      scriptExec(context, () => {
        asked += looks() === 1 ? 1 : 0;
        return { exitCode: 0, output: asked === 0 || listens(asked) ? "opsifier-ok\n" : "opsifier-silent\n" };
      });
    }

    it("takes no browser, so that the pages of others can be looked at", async () => {
      await deploy();
      const seen: string[] = [];
      show((look) => {
        seen.push(`look ${look}`);
        return [{}];
      });
      await proxyThatSays((asked) => {
        // The first time is the deployment's own. Every other finds the browser free.
        if (asked > 1 && asked < 5) {
          void urgentLane(context.deps).run(
            new AbortController().signal,
            () => seen.push("had to wait"),
            async () => seen.push("another site"),
          );
        }
        return asked >= 5;
      });
      const action = await check({ tag: "1.27" });
      expect(action.status).toBe("succeeded");
      expect(seen).toEqual(["look 1", "another site", "another site", "another site", "look 2"]);
      expect(action.log).toContain("Nothing listens on port 80 of web yet. It has 180 s to start.");
    });

    it("is looked at all the same once its time is over", async () => {
      await deploy();
      const asked: number[] = [];
      show((look) => {
        asked.push(askedOf(tools().calls.filter(isLook).at(-1) as ToolRequest).settleMs);
        return look === 1 || look > 3 ? [{}] : [{ status: 502 }];
      });
      const now = performance.now.bind(performance);
      let ahead = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now() + ahead);
      await proxyThatSays((times) => {
        ahead += times > 1 ? 100_000 : 0;
        return false;
      });
      const action = await check({ tag: "1.27" });
      expect(action.error).toBe("1 of 1 page got worse: /. Version 1 runs again.");
      expect(asked.slice(0, 2)).toEqual([0, 0]);
    });
  });

  it.each([5, 15])(
    "asks Docker again what runs when it does not answer, %i times in a row",
    async (times) => {
      await deploy();
      show((look) => (look === 1 || look > 3 ? [{}] : [{ status: 500 }]));
      const inspect = context.docker.inspectService.bind(context.docker);
      let silences = 0;
      vi.spyOn(context.docker, "inspectService").mockImplementation(async (name) => {
        if (looks() === 3 && silences < times) {
          silences += 1;
          throw new DockerDriverError("Docker does not answer", 500);
        }
        return inspect(name);
      });
      const action = await check({ tag: "1.27" });
      expect(silences).toBe(times);
      expect(action.error).toBe("1 of 1 page got worse: /. Version 1 runs again.");
      expect(await runs(OLD)).toBe(true);
      expect(await newest()).toMatchObject({ status: "reverted", reason: "worse" });
    },
  );

  it("is over whatever happens, and says what it could not do", async () => {
    await deploy();
    show((look) => (look === 1 ? [{}] : [{ status: 500 }]));
    const inspect = context.docker.inspectService.bind(context.docker);
    vi.spyOn(context.docker, "inspectService").mockImplementation(async (name) => {
      if (looks() >= 3) {
        throw new DockerDriverError("Docker does not answer", 500);
      }
      return inspect(name);
    });
    const { body } = await start({ tag: "1.27" });
    expect((await waitFor(body.id)).error).toContain("Docker does not answer");
    const { status, record, finishedAt } = rowOf(body.id);
    expect({ status, reason: record.reason }).toEqual({ status: "stuck", reason: "worse" });
    expect(finishedAt).not.toBeNull();
  });

  it("changes nothing when Docker does not say what runs before", async () => {
    await deploy();
    const inspect = context.docker.inspectService.bind(context.docker);
    vi.spyOn(context.docker, "inspectService").mockImplementation(async (name) => {
      if ((await state().catch(() => undefined))?.items[0]?.status === "running" && looks() === 0) {
        throw new DockerDriverError("Docker does not answer", 500);
      }
      return inspect(name);
    });
    const action = await check({ tag: "1.27" });
    expect(action.error).toBe("Docker does not answer. Nothing was changed.");
    expect(looks()).toBe(0);
    expect(await newest()).toMatchObject({ status: "failed", reason: "deploy-failed", canRevert: false });
  });

  it("says which pages still fail once the version from before is back", async () => {
    await deploy();
    show((look) => (look === 1 ? [{}] : [{ status: 500 }]));
    const action = await check({ tag: "1.27" });

    expect(action.error).toBe("1 of 1 page got worse: /. Version 1 runs again. Still not as before: /.");
    expect((await detailOf(action.id)).stillWorse).toEqual(["web /"]);
  });

  it("goes back when the new version does not start", async () => {
    await deploy();
    const before = await container();
    context.docker.taskFailure = ({ TaskTemplate }) =>
      TaskTemplate.ContainerSpec.Image.startsWith("nginx@") && TaskTemplate.ContainerSpec.Image !== before
        ? "task: non-zero exit (1)"
        : null;
    const action = await check({ tag: "1.27" });

    expect(action.status).toBe("failed");
    expect(action.error).toContain("Version 1 runs again.");
    expect(await newest()).toMatchObject({ status: "reverted", reason: "deploy-failed", release: null });
    expect(savedImage()).toBe(OLD);
    expect(await activeVersion()).toBe(1);
  });

  it("serves the pictures of each look, and drops them with the service", async () => {
    await deploy();
    const { id } = await check({ tag: "1.27" });
    const { views } = await detailOf(id);
    const files = views.flatMap(({ before, after }) => [before.picture, after?.picture ?? null]);
    expect(files).toEqual([
      "before-0-page-1.png",
      "after-0-page-1.png",
      "before-0-page-2.png",
      "after-0-page-2.png",
    ]);
    const picture = await api(`${WEB}/checked-deploys/${id}/files/${files[0]}`);
    expect(picture.status).toBe(200);
    expect(picture.headers.get("content-type")).toBe("image/png");
    expect((await api(`${WEB}/checked-deploys/${id}/files/before-0-page-9.png`)).status).toBe(404);
    expect((await api(`${WEB}/checked-deploys/nobody/files/${files[0]}`)).status).toBe(404);

    const folder = join(context.dataDir, "tests");
    expect(readdirSync(folder)).toContain(id);
    await api(WEB, "DELETE", { confirm: "web" });
    await until(() => !existsSync(join(folder, id)), "its pictures to go");
  });

  it("keeps the newest five, and no picture of the others", async () => {
    await deploy();
    const ids: string[] = [];
    for (let count = 0; count < 6; count += 1) {
      ids.unshift((await check()).id);
    }
    expect((await state()).items.map(({ id }) => id)).toEqual(ids.slice(0, 5));
    const folder = join(context.dataDir, "tests");
    await until(() => !existsSync(join(folder, ids[5] as string)), "its pictures to go");
    expect(existsSync(join(folder, ids[4] as string))).toBe(true);
  });

  it("keeps the one that can still be undone, however many failed since", async () => {
    await deploy();
    const { id: kept } = await check({ tag: "1.27" });
    show(() => [{ status: 500 }]);
    const failed: string[] = [];
    for (let count = 0; count < 6; count += 1) {
      failed.unshift((await check()).id);
    }
    expect((await state()).items.map(({ id, status }) => [id, status])).toEqual([
      ...failed.slice(0, 5).map((id) => [id, "failed"]),
      [kept, "kept"],
    ]);
    expect((await waitFor((await revert(kept)).body.id)).status).toBe("succeeded");
    expect(await runs(OLD)).toBe(true);
    // It had its time once it was undone.
    await check();
    expect((await state()).items.map(({ id }) => id)).not.toContain(kept);
  });
});

describe("the scripts that follow a deployment", () => {
  beforeEach(async () => {
    await deploy();
    expect((await addScript("migrate", "echo migrating")).status).toBe(201);
    expect((await addScript("warm", "echo warming")).status).toBe(201);
    expect((await addScript("by hand", "echo never", false)).status).toBe(201);
  });

  it("run inside it, once, and are told apart from those started by hand", async () => {
    const action = await check({ tag: "1.27" });
    expect(action.status).toBe("succeeded");
    expect(action.log).toContain("migrating");

    const { scripts } = await newest();
    expect(scripts.map(({ name, status, exitCode, during }) => [name, status, exitCode, during])).toEqual([
      ["migrate", "succeeded", 0, "deploy"],
      ["warm", "succeeded", 0, "deploy"],
    ]);
    // Nothing runs them again once the deployment has ended.
    await new Promise((resolve) => setTimeout(resolve, 30));
    const all = await scriptRuns();
    expect(all.map(({ scriptName, origin, status }) => [scriptName, origin, status])).toEqual([
      ["warm", "hook", "succeeded"],
      ["migrate", "hook", "succeeded"],
    ]);
    expect(all.map(({ id }) => id).toReversed()).toEqual(scripts.map(({ runId }) => runId));
  });

  it("stop at the first that fails, undo it all, then run again for the version from before", async () => {
    await api(`${WEB}/scripts/0`, "PUT", {
      name: "migrate",
      script: "echo no such table\nexit 3",
      runAfterDeploy: true,
    });
    const action = await check({ tag: "1.27" });

    expect(action.status).toBe("failed");
    expect(action.error).toBe(
      "A script that follows its deployments failed. migrate: it exited with code 3. Version 1 runs again.",
    );
    expect(await runs(OLD)).toBe(true);
    const { status, reason, scripts, pages } = await newest();
    expect({ status, reason, pages }).toEqual({
      status: "reverted",
      reason: "script-failed",
      pages: { compared: 0, worse: 0 },
    });
    expect(scripts.map(({ name, status: end, during }) => [name, end, during])).toEqual([
      ["migrate", "failed", "deploy"],
      ["migrate", "failed", "undo"],
    ]);
  });
});

describe("a script that is at work elsewhere", () => {
  const underWay = (origin: "console" | "schedule") =>
    insertRun(context.deps.db, {
      id: `earlier-${origin}`,
      projectName: "shop",
      serviceName: "web",
      scriptName: "migrate",
      origin,
      status: "running",
      execId: "exec-of-before",
      maxDurationSeconds: 3600,
      createdAt: new Date(context.deps.now()),
      startedAt: new Date(context.deps.now()),
    });
  const endsOf = async () => (await newest()).scripts.map(({ name, status }) => [name, status]);
  /** What Docker says of the process of that earlier run. */
  const itIs = (state: { running: boolean; exitCode: number | null } | null) => {
    const inspect = context.docker.inspectExec.bind(context.docker);
    vi.spyOn(context.docker, "inspectExec").mockImplementation(async (id) =>
      id === "exec-of-before" ? (state as Awaited<ReturnType<typeof inspect>>) : inspect(id),
    );
  };

  beforeEach(async () => {
    await deploy();
    expect((await addScript("migrate", "echo migrating")).status).toBe(201);
  });

  it("only waits its turn when it is asked for meanwhile, and keeps nothing from running", async () => {
    let resume = () => {};
    show((look) =>
      look === 1
        ? new Promise<void>((resolve) => {
            resume = resolve;
          })
        : undefined,
    );
    const { body } = await start({ tag: "1.27" });
    await until(() => looks() === 1, "the first look");
    const later = await api<ActionEntry>(`${WEB}/script-runs`, "POST", { script: "migrate" });
    expect(later.status).toBe(202);
    resume();

    expect((await waitFor(body.id)).status).toBe("succeeded");
    expect(await endsOf()).toEqual([["migrate", "succeeded"]]);
    expect((await waitFor(later.body.id)).status).toBe("succeeded");
  });

  it("runs after the one that ended with the version it was in", async () => {
    itIs(null);
    underWay("console");
    const action = await check({ tag: "1.27" });
    expect(action.status).toBe("succeeded");
    expect(action.log).toContain("Waiting for the end of the run of migrate that was already under way");
    expect(await endsOf()).toEqual([["migrate", "succeeded"]]);
  });

  it("is left out when it goes on, which says nothing against the version", async () => {
    itIs({ running: true, exitCode: null });
    underWay("schedule");
    const action = await check({ tag: "1.27" });
    expect(action.status).toBe("succeeded");
    expect(action.log).toContain("migrate was left out");
    expect(await endsOf()).toEqual([["migrate", "skipped"]]);
    expect(await runs(NEW)).toBe(true);
  });
});

describe("a script that never ends", () => {
  it("can be stopped by itself, during the deployment and during the way back", async () => {
    await deploy();
    expect((await addScript("stuck", "sleep 60")).status).toBe(201);
    const stopNext = async (count: number) => {
      const isStuck = async () => {
        const all = await scriptRuns();
        return all.length === count && all[0]?.status === "running";
      };
      await until(isStuck, `run ${count} of the script`);
      const [latest] = await scriptRuns();
      expect((await api(`${WEB}/script-runs/${latest?.id}/cancel`, "POST")).status).toBe(200);
    };
    const { body } = await start({ tag: "1.27" });
    await stopNext(1);
    await stopNext(2);

    const action = await waitFor(body.id);
    expect(action.status).toBe("failed");
    expect(action.error).toContain("A script that follows its deployments failed. stuck: it was cancelled.");
    expect(await runs(OLD)).toBe(true);
    const { status, scripts } = await newest();
    expect(status).toBe("reverted");
    expect(scripts.map(({ status: end, during }) => [end, during])).toEqual([
      ["cancelled", "deploy"],
      ["cancelled", "undo"],
    ]);
  });
});

describe("cancelling a checked deployment", () => {
  const cancel = (id: string) => api(`/actions/${id}/cancel`, "POST");

  it("changes nothing while the pages are looked at before", async () => {
    await deploy();
    const before = await swarm();
    let resume = () => {};
    show((look) =>
      look === 1
        ? new Promise<void>((resolve) => {
            resume = resolve;
          })
        : undefined,
    );
    const { body } = await start({ tag: "1.27" });
    await until(() => looks() === 1, "the first look");
    expect((await cancel(body.id)).status).toBe(200);
    resume();

    expect((await waitFor(body.id)).status).toBe("cancelled");
    expect((await swarm())?.version).toBe(before?.version);
    expect(await newest()).toMatchObject({ status: "failed", reason: "cancelled", canRevert: false });
  });

  it("goes back once the new version is in place, and can't be cancelled again meanwhile", async () => {
    await deploy();
    let resume = () => {};
    show((look) =>
      look === 2
        ? new Promise<void>((resolve) => {
            resume = resolve;
          })
        : undefined,
    );
    const { body } = await start({ tag: "1.27" });
    await until(() => looks() === 2, "the second look");
    expect(await runs(NEW)).toBe(true);
    expect((await cancel(body.id)).status).toBe(200);
    resume();

    const ended = await waitFor(body.id);
    expect(ended.log).toContain("Going back to version 1");
    expect(await runs(OLD)).toBe(true);
    expect(savedImage()).toBe(OLD);
    expect(await newest()).toMatchObject({ status: "reverted", reason: "cancelled" });
  });
});

describe("undoing one that was kept", () => {
  it("brings back the version from before and the tag it was saved with", async () => {
    await deploy();
    const { id } = await check({ tag: "1.27" });
    const accepted = await revert(id);
    expect(accepted.status).toBe(202);
    expect(accepted.body.title).toBe("Undo the last deployment of shop/web");
    const action = await waitFor(accepted.body.id);

    expect(action.status).toBe("succeeded");
    expect(action.type).toBe("service.checked-revert");
    expect(await runs(OLD)).toBe(true);
    expect(savedImage()).toBe(OLD);
    expect(await newest()).toMatchObject({ id, status: "reverted", reason: "asked", canRevert: false });
    expect(await refusal(revert(id))).toEqual({ status: 409, code: "checked_deploy_not_revertible" });
  });

  it("leaves an image alone that somebody saved since", async () => {
    await deploy();
    const { id } = await check({ tag: "1.27" });
    await setImage("nginx:1.28");
    await waitFor((await revert(id)).body.id);
    expect(await runs(OLD)).toBe(true);
    expect(savedImage()).toBe("nginx:1.28");
  });

  it("is refused before anything moves when the version from before was lost", async () => {
    await deploy();
    const { id } = await check({ tag: "1.27" });
    const inspect = context.docker.inspectImage.bind(context.docker);
    const old = (await inspect(OLD))?.id;
    vi.spyOn(context.docker, "inspectImage").mockImplementation(async (name) =>
      name === old ? null : inspect(name),
    );
    expect(await refusal(revert(id))).toEqual({ status: 409, code: "release_image_missing" });
    expect(await runs(NEW)).toBe(true);
    expect(await newest()).toMatchObject({ status: "kept" });
  });

  it("asks for the service's name, and is over once something else was deployed", async () => {
    await deploy();
    const { id } = await check({ tag: "1.27" });
    expect(await refusal(revert(id, "wrong"))).toEqual({ status: 409, code: "confirmation_mismatch" });
    expect((await refusal(revert("nobody"))).status).toBe(404);
    await deploy();
    expect((await newest()).canRevert).toBe(false);
    expect(await refusal(revert(id))).toEqual({ status: 409, code: "checked_deploy_not_revertible" });
  });
});

describe("the databases of a checked deployment", () => {
  let engine: FakeEngine;

  const environment = (env: string) => api(`${WEB}/environment`, "PUT", { env });
  const copies = async () => (await api<BackupsDocument>(`${DB}/backups`)).body.backups;
  const newestAfter = async (tag: string) => {
    await check({ tag });
    return newest();
  };
  const kept = async (name: string) =>
    (await copies()).filter((copy) => copy.name === name && copy.deletedAt === null);

  beforeEach(async () => {
    const created = await api<{ activeAction: ActionEntry | null }>("/projects/shop/databases", "POST", {
      name: "db",
      engine: "postgres",
      databaseName: "app",
    });
    await waitFor(created.body.activeAction?.id as string);
    engine = pretend({
      databases: ["postgres", "app"],
      dump: "-- before the update\nCREATE TABLE items (id int);\n",
    });
    await environment("DATABASE_URL=postgres://app:secret@shop_db:5432/app");
    await deploy();
  });

  it("are those the service is told to connect to, copied before the switch and kept to go back", async () => {
    expect((await state()).databases).toEqual([
      { service: "db", engine: "postgres", used: true, copied: true, stopped: false, sharedWith: [] },
    ]);
    const action = await check({ tag: "1.27" });

    expect(action.status).toBe("succeeded");
    expect(engine.dumps).toHaveLength(1);
    expect(engine.imports).toHaveLength(0);
    // It goes back where it comes from, so it says whose each table is, and what other accounts may do.
    expect(engine.dumps[0]?.command).not.toContain("--no-owner");
    expect(engine.dumps[0]?.command).not.toContain("--no-privileges");
    const [copy] = await copies();
    expect(copy).toMatchObject({
      name: "Before a checked deployment",
      databaseName: "app",
      status: "succeeded",
    });
    expect((await newest()).databases).toEqual([
      {
        service: "db",
        engine: "postgres",
        databaseName: "app",
        backupId: copy?.id,
        sizeBytes: copy?.sizeBytes,
        skipped: null,
        restored: false,
        heldBackupIds: [],
      },
    ]);
  });

  it("go back first, while the service is stopped, then the version", async () => {
    const order: string[] = [];
    show((look) => {
      order.push(`look ${look}`);
      return look === 2 || look === 3 ? [{ status: 500 }] : [{}];
    });
    engine.beforeImport = () => {
      const tasks = context.docker.listTasks({ service: "shop_web" });
      order.push("import");
      void tasks.then((all) => {
        order.push(
          `${all.filter(({ desiredState, state: now }) => desiredState === "running" && now === "running").length} running`,
        );
      });
    };
    const action = await check({ tag: "1.27" });

    expect(action.status).toBe("failed");
    expect(action.error).toBe(
      "1 of 1 page got worse: /. Version 1 runs again, with its databases as they were.",
    );
    expect(order).toEqual(["look 1", "look 2", "look 3", "import", "0 running", "look 4"]);
    // The whole of what it held goes, and only then does the copy come in.
    expect(engine.imports).toHaveLength(1);
    const played = engine.imports[0]?.stdin.toString("utf8") ?? "";
    const steps = ["BEGIN;", "DROP SCHEMA IF EXISTS", "-- before the update", "COMMIT;"];
    const places = steps.map((step) => played.indexOf(step));
    expect(places).not.toContain(-1);
    expect(places).toEqual([...places].sort((one, other) => one - other));
    // So does the copy of what it held a moment before, which may have to come back in its turn.
    expect(engine.dumps.map(({ command }) => command.includes("--no-owner"))).toEqual([false, false]);
    expect(await runs(OLD)).toBe(true);
    expect((await api<{ status: string }>(WEB)).body.status).toBe("running");
    expect((await newest()).databases).toMatchObject([{ databaseName: "app", restored: true }]);

    // Its own copy is of no use any more. What people wrote meanwhile stays among the backups.
    expect(await kept("Before a checked deployment")).toEqual([]);
    expect(await kept("Before restore")).toHaveLength(1);
  });

  it("leave one backup of what was written meanwhile, not one more each time", async () => {
    show((look) => (look % 4 === 2 || look % 4 === 3 ? [{ status: 500 }] : [{}]));
    for (const tag of ["1.27", "1.28"]) {
      expect((await newestAfter(tag)).status).toBe("reverted");
    }
    const held = await kept("Before restore");
    expect(held).toHaveLength(1);
    expect((await newest()).databases).toMatchObject([{ restored: true, heldBackupIds: [held[0]?.id] }]);
  });

  it("keep their copies as long as some page is not what it was, until the next one", async () => {
    show((look) => (look === 1 ? [{}] : [{ status: 500 }]));
    const action = await check({ tag: "1.27" });

    expect(action.error).toContain("with its databases as they were. Still not as before: /.");
    expect(action.log).toContain("so the copies of its databases stay among their backups");
    expect(await kept("Before a checked deployment")).toHaveLength(1);

    show(() => [{}]);
    const { id } = await check({ tag: "1.27" });
    const [copy, ...others] = await kept("Before a checked deployment");
    expect(others).toEqual([]);
    expect((await detailOf(id)).databases).toMatchObject([{ backupId: copy?.id }]);
  });

  it("change nothing to how it ends when what earlier ones kept can't be cleared", async () => {
    const { id } = await check({ tag: "1.27" });
    const target = { projectName: "shop", serviceName: "web" };
    const { record } = findCheckedDeploy(context.deps.db, target, id) as { record: CheckedDeployRecord };
    // What it kept can't be told any more.
    const databases = record.databases.map((one) => ({
      ...one,
      backupId: null,
      heldBackupIds: null as never,
    }));
    updateCheckedDeploy(context.deps.db, id, { record: { ...record, databases } });

    const action = await check({ tag: "1.28" });
    expect(action.status).toBe("succeeded");
    expect(action.log).toContain("Something was left to clear");
    expect(savedImage()).toBe("nginx:1.28");
  });

  it("go back too when a kept one is undone later", async () => {
    const { id } = await check({ tag: "1.27" });
    const action = await waitFor((await revert(id)).body.id);
    expect(action.status).toBe("succeeded");
    expect(engine.imports).toHaveLength(1);
    expect(action.log).toContain("Putting app of db back as it was");
    expect(await newest()).toMatchObject({
      status: "reverted",
      reason: "asked",
      databases: [{ restored: true }],
    });
    expect(await runs(OLD)).toBe(true);
  });

  it("are known to hold one or the other from the moment they do, should the panel stop right then", async () => {
    const { id } = await check({ tag: "1.27" });
    await refuseOldVersion();
    const seen: string[] = [];
    let over = false;
    const look = async () => {
      while (!over) {
        const restores = listRestores(context.deps.db, "shop", "db", new Date(0));
        const ended = restores.filter(({ status }) => status === "succeeded").length;
        const now = `${ended} ended, ${rowOf(id).record.databases[0]?.restored ? "back" : "not back"}`;
        if (seen.at(-1) !== now) {
          seen.push(now);
        }
        await new Promise((next) => setImmediate(next));
      }
    };
    const looking = look();
    const action = await waitFor((await revert(id)).body.id);
    over = true;
    await looking;
    expect(action.error).toContain("What ran a moment before runs again, with the data it had.");
    expect(seen).toEqual(["0 ended, not back", "1 ended, back", "2 ended, not back"]);
  });

  it("leave the version alone when they can't be copied", async () => {
    engine.options.dumpExit = 1;
    const before = await swarm();
    const action = await check({ tag: "1.27" });
    expect(action.status).toBe("failed");
    expect(action.error).toMatch(/^A database could not be copied\. .*Nothing was changed\.$/s);
    expect((await swarm())?.version).toBe(before?.version);
    expect(savedImage()).toBe(OLD);
    expect(await newest()).toMatchObject({ status: "failed", reason: "backup-failed", databases: [] });
  });

  it("go forward again when one of them can't go back, and say so", async () => {
    show((look) => (look === 1 ? [{}] : [{ status: 500 }]));
    engine.beforeImport = () => {
      engine.options.importExit = 1;
      engine.options.importStderr = "ERROR: disk full";
    };
    const action = await check({ tag: "1.27" });

    expect(action.status).toBe("failed");
    expect(action.error).toContain("It could not be undone.");
    expect(action.error).toContain("What ran a moment before runs again, with the data it had.");
    expect(await runs(NEW)).toBe(true);
    expect((await api<{ status: string }>(WEB)).body.status).toBe("running");
    const { status, reason, databases, canRevert } = await newest();
    expect({ status, reason, canRevert }).toEqual({ status: "stuck", reason: "worse", canRevert: true });
    expect(databases).toMatchObject([{ restored: false, heldBackupIds: [expect.any(String)] }]);
    expect(await kept("Before a checked deployment")).toHaveLength(1);

    // Its copy is still there: once there is room again, a person can finish the way back.
    engine.beforeImport = undefined;
    engine.options.importExit = 0;
    engine.options.importStderr = "";
    const { id } = await newest();
    expect((await waitFor((await revert(id)).body.id)).status).toBe("succeeded");
    expect(await newest()).toMatchObject({ status: "reverted", databases: [{ restored: true }] });
    expect(await runs(OLD)).toBe(true);

    // Each try took a backup of what it was about to replace. None outlives the next one.
    expect(await kept("Before restore")).toHaveLength(2);
    show(() => [{}]);
    expect((await newestAfter("1.27")).status).toBe("kept");
    expect(await kept("Before restore")).toEqual([]);
  });

  it("all go forward again when one of several can't go back", async () => {
    await environment("DATABASE_URL=postgres://app:secret@shop_db:5432/app\nCRM_DATABASE=crm");
    engine.options.databases = ["postgres", "app", "crm"];
    await deploy();
    show((look) => {
      engine.options.dump = `-- as it was at look ${look}\n`;
      return look === 1 ? [{}] : [{ status: 500 }];
    });
    engine.beforeImport = (_options, index) => {
      engine.options.importExit = index === 1 ? 1 : 0;
      engine.options.importStderr = index === 1 ? "ERROR: disk full" : "";
    };
    const action = await check({ tag: "1.27" });

    expect(action.error).toContain("It could not be undone. crm of db: ");
    expect(action.error).toContain("What ran a moment before runs again, with the data it had.");
    const played = engine.imports.map(({ stdin }) => /look \d/.exec(stdin.toString("utf8"))?.[0]);
    // The copy of one, that of the other which fails, then what the first held right before.
    expect(played).toEqual(["look 1", "look 1", "look 3"]);
    expect(await runs(NEW)).toBe(true);
    expect(await statusOf()).toBe("running");
    expect(await newest()).toMatchObject({
      status: "stuck",
      canRevert: true,
      databases: [{ restored: false }, { restored: false }],
    });
  });

  it("are in place all the same when the server says nothing right after", async () => {
    show((look) => (look === 2 || look === 3 ? [{ status: 500 }] : [{}]));
    engine.beforeImport = () => {
      engine.options.silentAfterImport = true;
    };
    const action = await check({ tag: "1.27" });
    expect(action.log).toContain("What was imported is in place all the same.");
    expect(action.error).toContain("Version 1 runs again, with its databases as they were.");
    expect(engine.imports).toHaveLength(1);
    expect(await newest()).toMatchObject({ status: "reverted", databases: [{ restored: true }] });
  });

  it("keep the name somebody gave them since, and go back under it", async () => {
    const { id } = await check({ tag: "1.27" });
    await settings({ databases: ["db"], fronts: [] });
    await run(`${DB}/stop`);
    const names = { projectName: "shop", name: "db2" };
    expect((await api(`${DB}/rename`, "POST", names)).status).toBe(200);
    await run("/projects/shop/services/db2/start");

    expect((await state()).settings.databases).toEqual(["db2"]);
    expect(await newest()).toMatchObject({ canRevert: true, databases: [{ service: "db2" }] });
    expect((await waitFor((await revert(id)).body.id)).status).toBe("succeeded");
    expect(engine.imports).toHaveLength(1);
    expect(engine.imports[0]?.options.service).toBe("shop_db2");
  });

  it("are left without their copies once the service itself is gone, unless they may still need them", async () => {
    const { id } = await check({ tag: "1.27" });
    expect(await kept("Before a checked deployment")).toHaveLength(1);
    const remove = async () => waitFor((await api<ActionEntry>(WEB, "DELETE", { confirm: "web" })).body.id);
    await run(`${WEB}/stop`);
    expect((await remove()).status).toBe("succeeded");
    expect(await kept("Before a checked deployment")).toEqual([]);

    await api("/projects/shop/services", "POST", { name: "web" });
    await setImage(OLD);
    await environment("DATABASE_URL=postgres://app:secret@shop_db:5432/app");
    await deploy();
    const other = await check({ tag: "1.27" });
    expect(other.id).not.toBe(id);
    updateCheckedDeploy(context.deps.db, other.id, { status: "stuck" });
    await run(`${WEB}/stop`);
    expect((await remove()).log).toContain("the copies of its databases stay among their backups");
    expect(await kept("Before a checked deployment")).toHaveLength(1);
  });

  it("are left alone when the service names others of the same server", async () => {
    engine.options.databases = ["postgres", "app", "crm"];
    const action = await check({ tag: "1.27" });
    expect(action.log).toContain("Of the databases of db, web names app. Left alone: postgres, crm.");
    expect((await newest()).databases.map(({ databaseName }) => databaseName)).toEqual(["app"]);
  });

  it("are all copied when it names none, since nothing says which", async () => {
    engine.options.databases = ["crm", "shop"];
    await check({ tag: "1.27" });
    expect((await newest()).databases.map(({ databaseName }) => databaseName)).toEqual(["crm", "shop"]);
  });

  it("are whichever a person chose instead, or none", async () => {
    expect((await settings({ databases: [], fronts: [] })).status).toBe(200);
    await check({ tag: "1.27" });
    expect((await newest()).databases).toEqual([]);
    expect(engine.dumps).toHaveLength(0);

    await environment("DB_NAME=app\nHOST=nowhere");
    await deploy();
    expect((await state()).databases).toMatchObject([{ service: "db", used: false }]);
    await settings({ databases: ["db"], fronts: [] });
    await check();
    expect((await newest()).databases).toMatchObject([{ service: "db", databaseName: "app" }]);
  });

  it("must still be there when a person chose them", async () => {
    await settings({ databases: ["db"], fronts: [] });
    await environment("");
    await run(`${DB}/stop`);
    await waitFor((await api<ActionEntry>(DB, "DELETE", { confirm: "db" })).body.id);
    expect((await state()).databases).toEqual([]);
    const missing = await start();
    expect(missing.status).toBe(409);
    // The interface says it in its own words, with the name of what is gone.
    expect(apiErrorOf(missing as never)).toMatchObject({
      code: "checked_database_missing",
      params: { database: "db" },
    });
  });

  it("say when somebody stopped them, and hold nothing else up", async () => {
    await run(`${DB}/stop`);
    expect((await state()).databases).toMatchObject([{ service: "db", stopped: true }]);
    const action = await check({ tag: "1.27" });
    expect(action.status).toBe("succeeded");
    expect((await newest()).databases).toMatchObject([
      { service: "db", backupId: null, skipped: "not-running" },
    ]);
  });

  it("stop it before any change when one should be running and is not", async () => {
    const listTasks = context.docker.listTasks.bind(context.docker);
    vi.spyOn(context.docker, "listTasks").mockImplementation(async (filter) =>
      filter?.service === "shop_db" ? [] : listTasks(filter),
    );
    const before = await swarm();
    const action = await check({ tag: "1.27" });
    expect(action.error).toBe(
      "A database could not be copied. db should be running and is not. Nothing was changed.",
    );
    expect((await swarm())?.version).toBe(before?.version);
    expect(await newest()).toMatchObject({ status: "failed", reason: "backup-failed", databases: [] });
  });

  it("wait for their turn: nothing else touches them meanwhile", async () => {
    let resume = () => {};
    show((look) =>
      look === 2
        ? new Promise<void>((resolve) => {
            resume = resolve;
          })
        : undefined,
    );
    const checked = await start({ tag: "1.27" });
    await until(() => looks() === 2, "the second look");
    expect((await refusal(api(`${DB}/restart`, "POST"))).status).toBe(409);
    // Nor does a restore by hand, which would replace what is being compared.
    const [copy] = await copies();
    const restore = api(`${DB}/backups/${copy?.id}/restore`, "POST", { databaseName: "app", confirm: "app" });
    expect(await refusal(restore)).toEqual({ status: 409, code: "service_busy" });
    const later = await api<ActionEntry>(`${DB}/deploy`, "POST");
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect((await api<ActionEntry>(`/actions/${later.body.id}`)).body.status).toBe("queued");
    resume();
    expect((await waitFor(checked.body.id)).status).toBe("succeeded");
    expect((await waitFor(later.body.id)).status).toBe("succeeded");
  });
});

describe("a way back that was cut short", () => {
  let engine: FakeEngine;
  let id: string;

  /** The panel stopped right after the database went back, before the version did. */
  async function cutShort(): Promise<string> {
    const { record } = rowOf(id);
    const [database] = record.databases;
    const copy = database?.backupId as string;
    await run(`${WEB}/stop`);
    updateCheckedDeploy(context.deps.db, id, {
      status: "running",
      record: {
        ...record,
        reason: "asked",
        databases: record.databases.map((one) => ({ ...one, restored: true })),
        internal: { ...record.internal, stopped: true, ahead: { [copy]: copy } },
      },
    });
    interruptLeftOver(context.deps.db, new Date());
    return copy;
  }

  beforeEach(async () => {
    const created = await api<{ activeAction: ActionEntry | null }>("/projects/shop/databases", "POST", {
      name: "db",
      engine: "postgres",
      databaseName: "app",
    });
    await waitFor(created.body.activeAction?.id as string);
    engine = pretend({ databases: ["postgres", "app"], dump: "-- before the update\n" });
    await api(`${WEB}/environment`, "PUT", {
      env: "DATABASE_URL=postgres://app:secret@shop_db:5432/app",
    });
    await deploy();
    ({ id } = await check({ tag: "1.27" }));
    expect((await newest()).status).toBe("kept");
  });

  it("starts nothing on databases that are not its version's, and can be finished", async () => {
    await cutShort();
    expect(await newest()).toMatchObject({
      status: "interrupted",
      reason: "asked",
      detail: "The panel stopped in the middle of it. It had stopped web.",
      canRevert: true,
    });
    expect(await refusal(api(`${WEB}/start`, "POST"))).toEqual({ status: 409, code: "undo_unfinished" });

    expect((await waitFor((await revert(id)).body.id)).status).toBe("succeeded");
    // The database was back already.
    expect(engine.imports).toEqual([]);
    expect(await runs(OLD)).toBe(true);
    expect(await statusOf()).toBe("running");
    expect(await newest()).toMatchObject({ status: "reverted", canRevert: false });
    await run(`${WEB}/stop`);
    expect((await run(`${WEB}/start`)).status).toBe("succeeded");
  });

  it("leaves a service that somebody had stopped as it was, when it can't go back", async () => {
    await run(`${WEB}/stop`);
    engine.options.importExit = 1;
    engine.options.importStderr = "ERROR: disk full";
    const action = await waitFor((await revert(id)).body.id);
    expect(action.error).toContain("It stays stopped, as it was, with the data it had.");
    expect(await statusOf()).toBe("stopped");
    expect(await newest()).toMatchObject({ status: "stuck", canRevert: true });
    // What it runs and what its database holds go together: starting it is up to them.
    expect((await run(`${WEB}/start`)).status).toBe("succeeded");
  });

  /** The panel stopped once Docker had taken an order, and before it noted it. */
  const forget = (stopped: boolean) => {
    const { spec } = findService(context.deps.db, "shop", "web") as ServiceRecord;
    saveServiceSpec(context.deps.db, "shop", "web", { ...spec, stopped }, new Date());
  };
  const cutBefore = (internal: Partial<CheckedDeployInternals>) => {
    const { record } = rowOf(id);
    updateCheckedDeploy(context.deps.db, id, {
      status: "running",
      record: { ...record, reason: "asked", internal: { ...record.internal, ...internal } },
    });
    interruptLeftOver(context.deps.db, new Date());
  };
  const replicas = async () => (await swarm())?.spec.Mode?.Replicated?.Replicas;

  it("starts the service again that it had stopped itself, when it can't go back the next time", async () => {
    await run(`${WEB}/stop`);
    cutBefore({ stopped: true });
    expect((await newest()).detail).toBe("The panel stopped in the middle of it. It had stopped web.");
    engine.options.importExit = 1;
    const action = await waitFor((await revert(id)).body.id);
    expect(action.error).toContain("What ran a moment before runs again, with the data it had.");
    expect(await statusOf()).toBe("running");
    expect(rowOf(id).record.internal.stopped).toBe(false);
  });

  it("stops a service that Docker runs, whatever the panel had the time to note", async () => {
    forget(true);
    const during: Promise<number | undefined>[] = [];
    engine.beforeImport = () => {
      during.push(replicas());
    };
    expect((await waitFor((await revert(id)).body.id)).status).toBe("succeeded");
    expect(await Promise.all(during)).toEqual([0]);
    expect(await replicas()).toBe(1);
    expect(await statusOf()).toBe("running");
  });

  it("starts a service that Docker does not run, whatever the panel had the time to note", async () => {
    await cutShort();
    forget(false);
    await refuseOldVersion();
    const action = await waitFor((await revert(id)).body.id);
    expect(action.error).toContain("What ran a moment before runs again, with the data it had.");
    expect(await replicas()).toBe(1);
  });

  it("ends a start that was cut short, without waiting for what is there already", async () => {
    forget(true);
    // Docker keeps what it runs when it is told nothing new. The simulated one replaces it each time.
    vi.spyOn(context.docker, "updateService").mockImplementation(async () => (await swarm()) as ServiceInfo);
    expect((await run(`${WEB}/start`)).error).toBeNull();
    expect(await statusOf()).toBe("running");
  });

  /** The panel stopped while it loaded something in the database, with this one to give back what it held. */
  const leaveUnfinished = (safetyBackupId: string) =>
    noteRestore(context, "shop", "db", { status: "failed", unresolved: true, safetyBackupId });

  it("puts a database back once more that was cut short on its way forward", async () => {
    const copy = await cutShort();
    const { record } = rowOf(id);
    const databases = record.databases.map((one) => ({ ...one, heldBackupIds: [copy] }));
    updateCheckedDeploy(context.deps.db, id, { record: { ...record, databases } });
    leaveUnfinished(copy);
    // Somebody tried to settle it by hand, which was cut short too.
    leaveUnfinished("theirs");
    // It went back before that, and holds nobody knows what since.
    expect(await refusal(api(`${WEB}/deploy`, "POST"))).toEqual({ status: 409, code: "undo_unfinished" });
    expect(await newest()).toMatchObject({ canRevert: true, databases: [{ restored: false }] });

    expect((await waitFor((await revert(id)).body.id)).status).toBe("succeeded");
    expect(engine.imports).toHaveLength(1);
    expect(await runs(OLD)).toBe(true);
    const { restores } = (await api<BackupsDocument>(`${DB}/backups`)).body;
    expect(restores.filter(({ unresolved }) => unresolved)).toEqual([]);
    await deploy();
  });

  it("is not taken for one because of a restore that somebody asked for", async () => {
    engine.options.importExit = 1;
    expect((await waitFor((await revert(id)).body.id)).status).toBe("failed");
    expect(await newest()).toMatchObject({ status: "stuck", canRevert: true });
    leaveUnfinished("another");
    await run(`${WEB}/stop`);
    expect((await run(`${WEB}/start`)).status).toBe("succeeded");
    await deploy();
  });

  it("starts nothing when the server can't say whether its copy went in, until it is undone again", async () => {
    Object.assign(engine.options, { loses: "exit code", noMarker: true, transactionStatus: null });
    const action = await waitFor((await revert(id)).body.id);
    expect(action.error).toContain("The server could not say whether the import went in.");
    expect(action.error).toContain("Nobody can tell what db holds now, so nothing was started on it.");
    expect(await statusOf()).toBe("stopped");
    expect(await refusal(api(`${WEB}/start`, "POST"))).toEqual({ status: 409, code: "undo_unfinished" });

    Object.assign(engine.options, { loses: undefined, noMarker: false });
    expect((await waitFor((await revert(id)).body.id)).status).toBe("succeeded");
    expect(await runs(OLD)).toBe(true);
  });

  it("goes on with a copy that went in, though Docker never said so", async () => {
    Object.assign(engine.options, { loses: "exit code", noMarker: true, transactionStatus: "committed" });
    expect((await waitFor((await revert(id)).body.id)).status).toBe("succeeded");
    expect(engine.imports).toHaveLength(1);
    expect(await newest()).toMatchObject({ status: "reverted", databases: [{ restored: true }] });
  });

  it("goes forward from there too, when the version can't follow", async () => {
    await cutShort();
    await refuseOldVersion();
    const action = await waitFor((await revert(id)).body.id);
    expect(action.status).toBe("failed");
    expect(action.error).toContain("no space left on device");
    expect(action.error).toContain("What ran a moment before runs again, with the data it had.");
    expect(engine.imports).toHaveLength(1);
    expect(await runs(NEW)).toBe(true);
    expect(await statusOf()).toBe("running");
    expect(await newest()).toMatchObject({
      status: "stuck",
      canRevert: true,
      databases: [{ restored: false }],
    });
  });

  it("goes forward at once when the version from before was lost meanwhile", async () => {
    await cutShort();
    const inspect = context.docker.inspectImage.bind(context.docker);
    const old = (await inspect(OLD))?.id;
    vi.spyOn(context.docker, "inspectImage").mockImplementation(async (name) =>
      name === old ? null : inspect(name),
    );
    const accepted = await revert(id);
    // Refusing it would leave no way out: nothing starts before it is finished.
    expect(accepted.status).toBe(202);
    const action = await waitFor(accepted.body.id);
    expect(action.error).toContain("is no longer on this server, and a rollback never pulls one.");
    expect(action.error).toContain("What ran a moment before runs again, with the data it had.");
    expect(engine.imports).toHaveLength(1);
    expect(await runs(NEW)).toBe(true);
    expect((await run(`${WEB}/deploy`)).status).toBe("succeeded");
  });

  it("is over once the service was deployed since", async () => {
    await cutShort();
    await deploy();
    expect((await newest()).canRevert).toBe(false);
    await run(`${WEB}/stop`);
    expect((await run(`${WEB}/start`)).status).toBe("succeeded");
  });
});

describe("what else works with its databases", () => {
  let engine: FakeEngine;
  const busy = async (name: string) =>
    (await context.docker.listTasks({ service: name })).filter(
      ({ desiredState, state: now }) => desiredState === "running" && now === "running",
    ).length;
  const worseOnce = () => show((look) => (look === 2 || look === 3 ? [{ status: 500 }] : [{}]));

  beforeEach(async () => {
    const created = await api<{ activeAction: ActionEntry | null }>("/projects/shop/databases", "POST", {
      name: "db",
      engine: "postgres",
      databaseName: "app",
    });
    await waitFor(created.body.activeAction?.id as string);
    engine = pretend({ databases: ["postgres", "app"], dump: "-- before the update\n" });
    const env = "DATABASE_URL=postgres://app:secret@shop_db:5432/app";
    await api(`${WEB}/environment`, "PUT", { env });
    await deploy();
    await api("/projects/shop/services", "POST", { name: "worker" });
    await api(`${WORKER}/source`, "PUT", { image: OLD });
    await api(`${WORKER}/environment`, "PUT", { env });
    expect((await run(`${WORKER}/deploy`)).status).toBe("succeeded");
  });

  it("stops while they go back, then runs again", async () => {
    expect((await state()).databases).toMatchObject([{ service: "db", sharedWith: ["worker"] }]);
    worseOnce();
    const during: Promise<number>[] = [];
    engine.beforeImport = () => {
      during.push(busy("shop_worker"));
    };
    const action = await check({ tag: "1.27" });

    expect(action.error).toContain("Version 1 runs again, with its databases as they were.");
    expect(await Promise.all(during)).toEqual([0]);
    expect(action.log).toContain("Stopping worker, which works with the same databases");
    expect(action.log).toContain("Starting worker again");
    expect(await statusOf(WORKER)).toBe("running");
    expect(rowOf(action.id).record.internal.paused).toEqual([]);
  });

  it("stays as it is when nothing goes back, or when somebody had stopped it", async () => {
    const kept = await check({ tag: "1.27" });
    expect(kept.log).not.toContain("Stopping worker");

    await run(`${WORKER}/stop`);
    const undone = await waitFor((await revert(kept.id)).body.id);
    expect(undone.status).toBe("succeeded");
    expect(undone.log).not.toContain("worker");
    expect(await statusOf(WORKER)).toBe("stopped");
  });

  it("is a stack too", async () => {
    await run(`${WORKER}/stop`);
    await waitFor((await api<ActionEntry>(WORKER, "DELETE", { confirm: "worker" })).body.id);
    await api("/projects/shop/compose", "POST", { name: "jobs" });
    const content =
      "services:\n  queue:\n    image: redis:7-alpine\n    restart: always\n    environment:\n      DATABASE_URL: postgres://app:secret@shop_db:5432/app\n";
    const JOBS = "/projects/shop/services/jobs";
    expect((await api(`${JOBS}/compose/source`, "PUT", { type: "inline", content })).status).toBe(200);
    expect((await run(`${JOBS}/deploy`, {})).error).toBeNull();
    expect((await state()).databases).toMatchObject([{ sharedWith: ["jobs"] }]);

    worseOnce();
    const during: Promise<string>[] = [];
    engine.beforeImport = () => {
      during.push(statusOf(JOBS));
    };
    const action = await check({ tag: "1.27" });
    expect(await Promise.all(during)).toEqual(["stopped"]);
    expect(action.log).toContain("Stopping jobs, which works with the same databases");
    expect(action.log).toContain("Starting jobs again");
    expect(await statusOf(JOBS)).toBe("running");

    // What it runs with counts for a stack too, whatever is saved since.
    const other = content.replace("shop_db", "elsewhere");
    await api(`${JOBS}/compose/source`, "PUT", { type: "inline", content: other });
    expect((await state()).databases).toMatchObject([{ sharedWith: ["jobs"] }]);
  });

  describe("and is a stack that did not do as it was told", () => {
    const JOBS = "/projects/shop/services/jobs";
    /** What was asked of it, in order. One of them can fail. */
    let asked: string[];
    let failing: "stop" | "start" | null;

    beforeEach(async () => {
      await api("/projects/shop/compose", "POST", { name: "jobs" });
      const content =
        "services:\n  queue:\n    image: redis:7-alpine\n    restart: always\n    environment:\n      DATABASE_URL: postgres://app:secret@shop_db:5432/app\n";
      await api(`${JOBS}/compose/source`, "PUT", { type: "inline", content });
      expect((await run(`${JOBS}/deploy`, {})).error).toBeNull();
      worseOnce();
      asked = [];
      const answer = tools().handler as NonNullable<FakeTools["handler"]>;
      tools().handler = async (request) => {
        const what = request.args.find((arg) => arg === "stop" || arg === "start");
        if (what === undefined || !request.args.some((arg) => arg.includes("jobs"))) {
          return answer(request);
        }
        asked.push(what);
        return what === failing
          ? { exitCode: 1, tail: ["Error response from daemon: one of its containers is stuck"] }
          : answer(request);
      };
    });

    it("is started again when it did not stop to the end", async () => {
      failing = "stop";
      const action = await check({ tag: "1.27" });
      expect(action.error).toContain("one of its containers is stuck");
      expect(action.error).toContain("What ran a moment before runs again, with the data it had.");
      // The panel counts it as running, and a part of it may be down.
      expect(asked).toEqual(["stop", "start"]);
    });

    it("is stopped again when it did not start to the end", async () => {
      failing = "start";
      engine.options.importExit = 1;
      const { id, error } = await check({ tag: "1.27" });
      expect(error).toContain("jobs could not be started again");
      expect(await statusOf(JOBS)).toBe("stopped");

      failing = null;
      engine.options.importExit = 0;
      expect((await waitFor((await revert(id)).body.id)).status).toBe("succeeded");
      // The panel counts it as stopped, and a part of it may be at work in the databases.
      expect(asked).toEqual(["stop", "start", "stop", "start"]);
      expect(await statusOf(JOBS)).toBe("running");
    });
  });

  it("is deployed after it, never meanwhile", async () => {
    let resume = () => {};
    show((look) =>
      look === 2
        ? new Promise<void>((resolve) => {
            resume = resolve;
          })
        : undefined,
    );
    const checked = await start({ tag: "1.27" });
    await until(() => looks() === 2, "the second look");
    expect((await refusal(api(`${WORKER}/restart`, "POST"))).status).toBe(409);
    const later = await api<ActionEntry>(`${WORKER}/deploy`, "POST");
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect((await api<ActionEntry>(`/actions/${later.body.id}`)).body.status).toBe("queued");
    resume();
    expect((await waitFor(checked.body.id)).status).toBe("succeeded");
    expect((await waitFor(later.body.id)).status).toBe("succeeded");
  });

  it("keeps it from being undone once another version of it was deployed", async () => {
    const { id } = await check({ tag: "1.27" });
    await run(`${WORKER}/restart`);
    expect((await newest()).canRevert).toBe(true);
    await run(`${WORKER}/deploy`);
    expect((await newest()).canRevert).toBe(false);
    expect(await refusal(revert(id))).toEqual({ status: 409, code: "checked_deploy_not_revertible" });
  });

  describe("since it was deployed", () => {
    const LATE = "/projects/shop/services/late";
    const env = "DATABASE_URL=postgres://app:secret@shop_db:5432/app";
    const add = async (before = "") => {
      await api("/projects/shop/services", "POST", { name: "late" });
      await api(`${LATE}/source`, "PUT", { image: OLD });
      await api(`${LATE}/environment`, "PUT", { env: before });
    };

    it("keeps it from being undone: what it wrote there is its own", async () => {
      const { id } = await check({ tag: "1.27" });
      await add(env);
      // Nothing of it ever ran.
      expect((await newest()).canRevert).toBe(true);
      expect((await run(`${LATE}/deploy`)).status).toBe("succeeded");
      expect((await newest()).canRevert).toBe(false);
      expect((await detailOf(id)).canRevert).toBe(false);
      expect(await refusal(revert(id))).toEqual({ status: 409, code: "checked_deploy_not_revertible" });
    });

    it("counts from the moment it runs with them, not from the one it was told to", async () => {
      await add();
      expect((await run(`${LATE}/deploy`)).status).toBe("succeeded");
      await check({ tag: "1.27" });
      await api(`${LATE}/environment`, "PUT", { env });
      expect((await state()).databases).toMatchObject([{ sharedWith: ["late", "worker"] }]);
      expect((await newest()).canRevert).toBe(true);
      expect((await run(`${LATE}/deploy`)).status).toBe("succeeded");
      expect((await newest()).canRevert).toBe(false);
    });

    it("does not leave one half way that was begun", async () => {
      worseOnce();
      const update = context.docker.updateService.bind(context.docker);
      let full = true;
      vi.spyOn(context.docker, "updateService").mockImplementation(async (name, spec, options) => {
        if (full && name === "shop_worker" && spec.Mode?.Replicated?.Replicas === 1) {
          throw new DockerDriverError("no space left on device", 500);
        }
        return update(name, spec, options);
      });
      const { id } = await check({ tag: "1.27" });
      full = false;
      await add(env);
      await run(`${LATE}/deploy`);
      expect((await waitFor((await revert(id)).body.id)).status).toBe("succeeded");
      expect(await statusOf(WORKER)).toBe("running");
    });
  });

  describe("and comes while it is under way", () => {
    const LATE = "/projects/shop/services/late";
    const JOBS = "/projects/shop/services/jobs";
    const env = "DATABASE_URL=postgres://app:secret@shop_db:5432/app";
    const add = async (told = env, image = OLD) => {
      await api("/projects/shop/services", "POST", { name: "late" });
      await api(`${LATE}/source`, "PUT", { image });
      await api(`${LATE}/environment`, "PUT", { env: told });
    };
    /** Asks for it, and stops at the copy of its database, which ends once `engine.release()` is called. */
    const reachCopy = async () => {
      engine.holdDumps = true;
      const { body } = await start({ tag: "1.27" });
      await until(() => engine.held() === 1, "the copy");
      engine.holdDumps = false;
      return body.id;
    };
    const logOf = async (id: string) => (await api<Finished>(`/actions/${id}`)).body.log;
    const waits = (id: string) =>
      until(
        async () =>
          (await logOf(id)).includes(
            'Waiting for the end of "Deploy shop/web at 1.27 and check it", which looks after a database this works with',
          ),
        "it to say what it waits for",
      );
    /** Holds these images back until each is let go. */
    const holdPulls = (...images: string[]) => {
      const gates = new Map(
        images.map((image) => {
          let open = () => {};
          const opened = new Promise<void>((resolve) => {
            open = resolve;
          });
          return [image, { opened, open: () => open() }] as const;
        }),
      );
      const pull = context.docker.pullImage.bind(context.docker);
      vi.spyOn(context.docker, "pullImage").mockImplementation(async (name, ...rest) => {
        await gates.get(name)?.opened;
        return pull(name, ...rest);
      });
      return (image: string) => gates.get(image)?.open();
    };

    it("waits for its end, since what it wrote would go back with the rest", async () => {
      worseOnce();
      const id = await reachCopy();
      await add();
      const during: Promise<ServiceInfo | null>[] = [];
      engine.beforeImport = () => {
        during.push(swarm("shop_late"));
      };
      const late = (await api<ActionEntry>(`${LATE}/deploy`, "POST")).body.id;
      await waits(late);
      engine.release();

      expect((await waitFor(id)).error).toContain("Version 1 runs again, with its databases as they were.");
      expect(await Promise.all(during)).toEqual([null]);
      expect((await waitFor(late)).status).toBe("succeeded");
      expect(await busy("shop_late")).toBe(1);
      // It was said once, however long that took.
      expect((await logOf(late)).split("Waiting for the end of").length).toBe(2);
    });

    it("is a stack too, or a version that comes back and was told so", async () => {
      await add("DATABASE_URL=postgres://app:secret@shop_db:5432/app", "nginx:1.25");
      expect((await run(`${LATE}/deploy`)).status).toBe("succeeded");
      await api(`${LATE}/environment`, "PUT", { env: "TITLE=shop" });
      expect((await run(`${LATE}/deploy`)).status).toBe("succeeded");
      await reachCopy();
      expect((await state()).databases).toMatchObject([{ sharedWith: ["worker"] }]);

      await api("/projects/shop/compose", "POST", { name: "jobs" });
      const content =
        "services:\n  queue:\n    image: redis:7-alpine\n    restart: always\n    environment:\n      DATABASE_URL: postgres://app:secret@shop_db:5432/app\n";
      await api(`${JOBS}/compose/source`, "PUT", { type: "inline", content });
      const stack = (await api<ActionEntry>(`${JOBS}/deploy`, "POST", {})).body.id;
      const back = (await api<ActionEntry>(`${LATE}/releases/1/rollback`, "POST", { confirm: "late" })).body;
      await Promise.all([waits(stack), waits(back.id)]);
      expect(await statusOf(JOBS)).not.toBe("running");
      engine.release();
      expect((await waitFor(stack)).status).toBe("succeeded");
      expect((await waitFor(back.id)).status).toBe("succeeded");
    });

    it("waits for nothing when it works with something else, and can be cancelled when it waits", async () => {
      const id = await reachCopy();
      await add("TITLE=shop");
      expect((await run(`${LATE}/deploy`)).log).not.toContain("Waiting for the end of");
      await api(`${LATE}/environment`, "PUT", { env });
      const late = (await api<ActionEntry>(`${LATE}/deploy`, "POST")).body.id;
      await waits(late);
      expect((await api(`/actions/${late}/cancel`, "POST")).status).toBe(200);
      expect((await waitFor(late)).status).toBe("cancelled");
      engine.release();
      expect((await waitFor(id)).status).toBe("succeeded");
    });

    it("is waited for when it is on its way already, and takes part from then on", async () => {
      const letGo = holdPulls("nginx:1.25");
      await add(env, "nginx:1.25");
      const late = (await api<ActionEntry>(`${LATE}/deploy`, "POST")).body.id;
      worseOnce();
      const { body } = await start({ tag: "1.27" });
      await until(async () => (await logOf(late)).includes("nginx:1.25"), "its image to be asked for");
      expect((await api<Finished>(`/actions/${body.id}`)).body.status).toBe("queued");
      expect(looks()).toBe(0);
      letGo("nginx:1.25");

      expect((await waitFor(late)).status).toBe("succeeded");
      const action = await waitFor(body.id);
      expect(action.error).toContain("Version 1 runs again, with its databases as they were.");
      expect(action.log).toContain("Stopping late, which works with the same databases");
      expect(await statusOf(LATE)).toBe("running");
    });

    it("keeps one from being undone that was asked for while it was on its way", async () => {
      const { id } = await check({ tag: "1.27" });
      const letGo = holdPulls("nginx:1.25");
      await add(env, "nginx:1.25");
      const late = (await api<ActionEntry>(`${LATE}/deploy`, "POST")).body.id;
      const undo = await revert(id);
      expect(undo.status).toBe(202);
      expect((await api<Finished>(`/actions/${undo.body.id}`)).body.status).toBe("queued");
      letGo("nginx:1.25");

      expect((await waitFor(late)).status).toBe("succeeded");
      expect((await waitFor(undo.body.id)).error).toContain("This deployment can no longer be undone");
      expect(engine.imports).toHaveLength(0);
      expect(await runs(NEW)).toBe(true);
    });

    it("ends one that was asked for before it was there, unless nothing is at work on it", async () => {
      const letGo = holdPulls("nginx:1.24", "nginx:1.25");
      await setImage("nginx:1.24");
      const before = (await api<ActionEntry>(`${WEB}/deploy`, "POST")).body.id;
      const { body } = await start({ tag: "1.27" });
      expect(body.status).toBe("queued");
      await add(env, "nginx:1.25");
      const late = (await api<ActionEntry>(`${LATE}/deploy`, "POST")).body.id;
      letGo("nginx:1.24");
      expect((await waitFor(before)).status).toBe("succeeded");
      expect((await waitFor(body.id)).error).toBe(
        "late takes part in it since this was asked for. Nothing was changed: ask again.",
      );
      letGo("nginx:1.25");
      expect((await waitFor(late)).status).toBe("succeeded");
    });

    it("ends a way back in the same case, before anything moved", async () => {
      const { id } = await check({ tag: "1.27" });
      let restarted = () => {};
      const gate = new Promise<void>((resolve) => {
        restarted = resolve;
      });
      const update = context.docker.updateService.bind(context.docker);
      vi.spyOn(context.docker, "updateService").mockImplementationOnce(async (...asked) => {
        await gate;
        return update(...asked);
      });
      await api(`${WEB}/restart`, "POST");
      const undo = (await revert(id)).body;
      expect(undo.status).toBe("queued");
      const letGo = holdPulls("nginx:1.25");
      await add(env, "nginx:1.25");
      const late = (await api<ActionEntry>(`${LATE}/deploy`, "POST")).body.id;
      restarted();
      expect((await waitFor(undo.id)).error).toBe(
        "late takes part in it since this was asked for. Nothing was changed: ask again.",
      );
      expect(engine.imports).toHaveLength(0);
      expect(await runs(NEW)).toBe(true);
      letGo("nginx:1.25");
      expect((await waitFor(late)).status).toBe("succeeded");
    });

    it("keeps nothing from going on for as long as it was only added", async () => {
      const letGo = holdPulls("nginx:1.24");
      await setImage("nginx:1.24");
      await api(`${WEB}/deploy`, "POST");
      const { body } = await start({ tag: "1.27" });
      await add();
      letGo("nginx:1.24");
      expect((await waitFor(body.id)).status).toBe("succeeded");
    });
  });

  it("stops by what it runs with, not by what it was told since", async () => {
    await api(`${WORKER}/environment`, "PUT", { env: "DATABASE_URL=" });
    expect((await state()).databases).toMatchObject([{ sharedWith: ["worker"] }]);
    worseOnce();
    const action = await check({ tag: "1.27" });
    expect(action.log).toContain("Stopping worker, which works with the same databases");
    expect(await statusOf(WORKER)).toBe("running");
  });

  it("is said when it can't start again, and can be started by undoing it once more", async () => {
    worseOnce();
    const update = context.docker.updateService.bind(context.docker);
    let full = true;
    vi.spyOn(context.docker, "updateService").mockImplementation(async (name, spec, options) => {
      if (full && name === "shop_worker" && spec.Mode?.Replicated?.Replicas === 1) {
        throw new DockerDriverError("no space left on device", 500);
      }
      return update(name, spec, options);
    });
    const action = await check({ tag: "1.27" });
    expect(action.error).toMatch(
      /Version 1 runs again, with its databases as they were\. worker could not be started again: .*no space left on device/,
    );
    expect(await runs(OLD)).toBe(true);
    expect(await newest()).toMatchObject({
      status: "stuck",
      canRevert: true,
      databases: [{ restored: true }],
    });
    // What it runs and what its databases hold go together: nothing keeps it from starting.
    await run(`${WEB}/stop`);
    expect((await run(`${WEB}/start`)).status).toBe("succeeded");

    full = false;
    expect((await waitFor((await revert(action.id)).body.id)).status).toBe("succeeded");
    expect(await statusOf(WORKER)).toBe("running");
    expect(engine.imports).toHaveLength(1);
    expect(await newest()).toMatchObject({ status: "reverted", canRevert: false });
  });
});

describe("a database whose imports are no transaction", () => {
  let engine: FakeEngine;

  beforeEach(async () => {
    const created = await api<{ activeAction: ActionEntry | null }>("/projects/shop/databases", "POST", {
      name: "db",
      engine: "mysql",
      databaseName: "app",
    });
    await waitFor(created.body.activeAction?.id as string);
    engine = pretend({
      version: "9.1.0",
      databases: ["app"],
      dump: "-- before the update\nCREATE TABLE orders (id int);\n",
      objects: ["BASE TABLE:orders"],
    });
    await api(`${WEB}/environment`, "PUT", { env: "DB_HOST=shop_db\nDB_NAME=app" });
    await deploy();
    show((look) => (look === 1 ? [{}] : [{ status: 500 }]));
  });

  it("holds nothing of the new version any more once it went back", async () => {
    const { body } = await start({ tag: "1.27" });
    await until(() => engine.dumps.length === 1, "the copy");
    // What the update of the new version made of it.
    engine.options.objects = ["BASE TABLE:orders", "BASE TABLE:invoices", "VIEW:late"];
    const action = await waitFor(body.id);
    expect(action.error).toContain("with its databases as they were");
    const dropped = engine.scripts.filter((script) => script.includes("DROP "));
    expect(dropped).toHaveLength(1);
    expect(dropped[0]?.split("\n").filter((line) => line.startsWith("DROP "))).toEqual([
      "DROP TABLE IF EXISTS `orders`, `invoices`;",
      "DROP VIEW IF EXISTS `late`;",
    ]);
    expect(engine.imports).toHaveLength(1);
    // This server keeps them all the same, which is not left unsaid.
    expect(action.log).toContain("Still there once it was emptied: BASE TABLE:orders, BASE TABLE:invoices");
  });

  it("keeps all it holds when something else keeps one of its tables in use", async () => {
    // MariaDB's client repeats the statement before it says what is wrong with it.
    engine.options.dropRefusal =
      "--------------\nDROP TABLE IF EXISTS `orders`\n--------------\n\nERROR 1205 (HY000) at line 3: Lock wait timeout exceeded; try restarting transaction\n";
    const action = await check({ tag: "1.27" });
    expect(action.error).toContain(
      "It could not be undone. app of db: Something else kept a table in use for 5 minutes. What ran a moment before runs again, with the data it had.",
    );
    // Loading what it held would only wait for that table again.
    expect(engine.imports).toEqual([]);
    const { id, status, canRevert } = await newest();
    expect({ status, canRevert }).toEqual({ status: "stuck", canRevert: true });

    engine.options.dropRefusal = undefined;
    expect((await waitFor((await revert(id)).body.id)).status).toBe("succeeded");
    expect(engine.imports).toHaveLength(1);
    expect(await runs(OLD)).toBe(true);
  });

  it("is named when not even what it held could be given back to it", async () => {
    engine.options.importExit = 1;
    engine.options.importStderr = "ERROR 1021: Disk full\n";
    const action = await check({ tag: "1.27" });
    expect(action.error).toContain(
      "Nobody can tell what db holds now, so nothing was started on it. Undo this deployment again to finish, or settle that restore among the backups of db and start what was stopped: web.",
    );
    const { id, status, canRevert } = await newest();
    expect({ status, canRevert }).toEqual({ status: "stuck", canRevert: true });
    // Its site on an empty database could be anybody's to install.
    expect(await statusOf()).toBe("stopped");
    expect(await refusal(api(`${WEB}/start`, "POST"))).toEqual({ status: 409, code: "undo_unfinished" });

    // Its copy replaces all of it, which settles the restore too.
    engine.options.importExit = 0;
    engine.options.importStderr = "";
    expect((await waitFor((await revert(id)).body.id)).status).toBe("succeeded");
    expect(await runs(OLD)).toBe(true);
    const { restores } = (await api<BackupsDocument>(`${DB}/backups`)).body;
    expect(restores.filter(({ unresolved }) => unresolved)).toEqual([]);
  });

  describe("left half way", () => {
    const UNFINISHED = { status: 409, code: "undo_unfinished" };
    const loads = (well: boolean) => {
      engine.options.importExit = well ? 0 : 1;
      engine.options.importStderr = well ? "" : "ERROR 1021: Disk full\n";
    };
    const JOBS = "/projects/shop/services/jobs";
    const addStack = async () => {
      await api("/projects/shop/compose", "POST", { name: "jobs" });
      const content =
        "services:\n  queue:\n    image: redis:7-alpine\n    restart: always\n    environment:\n      DB_HOST: shop_db\n      DB_NAME: app\n";
      await api(`${JOBS}/compose/source`, "PUT", { type: "inline", content });
      expect((await run(`${JOBS}/deploy`, {})).error).toBeNull();
    };
    /** Neither its copy nor what it held could be loaded: nobody knows what it holds. */
    async function leaveHalfWay(): Promise<string> {
      loads(false);
      const { id } = await check({ tag: "1.27" });
      expect(await newest()).toMatchObject({ status: "stuck", canRevert: true });
      loads(true);
      return id;
    }

    it("has no version run on it, whichever way it is asked for, and can still be undone", async () => {
      const id = await leaveHalfWay();
      const before = (await swarm())?.version;
      expect(await refusal(api(`${WEB}/start`, "POST"))).toEqual(UNFINISHED);
      expect(await refusal(api(`${WEB}/deploy`, "POST"))).toEqual(UNFINISHED);
      const rollback = api(`${WEB}/releases/1/rollback`, "POST", { confirm: "web" });
      expect(await refusal(rollback)).toEqual(UNFINISHED);
      expect((await swarm())?.version).toBe(before);

      expect((await waitFor((await revert(id)).body.id)).status).toBe("succeeded");
      expect(await runs(OLD)).toBe(true);
      await deploy();
    });

    it("has no version run on it that was only waiting for its turn", async () => {
      await addStack();
      loads(false);
      const { body } = await start({ tag: "1.27" });
      await until(() => engine.dumps.length === 1, "the copy");
      const later = await api<ActionEntry>(`${WEB}/deploy`, "POST");
      expect(later.status).toBe(202);
      const stack = await api<ActionEntry>(`${JOBS}/deploy`, "POST", {});
      expect(stack.status).toBe(202);
      expect((await waitFor(body.id)).status).toBe("failed");
      const refused = await waitFor(later.body.id);
      expect(refused.status).toBe("failed");
      expect(refused.error).toContain("Undo it again, among its deployments, to finish.");
      expect(await statusOf()).toBe("stopped");
      expect((await waitFor(stack.body.id)).error).toContain("Undo that deployment again to finish");
      expect(await statusOf(JOBS)).toBe("stopped");
      expect((await newest()).canRevert).toBe(true);
    });

    it("has nothing else run on it that works with it, and leaves the others alone", async () => {
      const add = async (name: string, env: string) => {
        await api("/projects/shop/services", "POST", { name });
        await api(`/projects/shop/services/${name}/source`, "PUT", { image: OLD });
        await api(`/projects/shop/services/${name}/environment`, "PUT", { env });
        expect((await run(`/projects/shop/services/${name}/deploy`)).status).toBe("succeeded");
      };
      await add("worker", "DB_HOST=shop_db\nDB_NAME=app");
      await add("front", "TITLE=shop");
      await addStack();
      const id = await leaveHalfWay();
      expect([await statusOf(WORKER), await statusOf(JOBS)]).toEqual(["stopped", "stopped"]);
      expect((await newest()).detail).toContain("start what was stopped: web, jobs, worker.");
      for (const path of [`${WORKER}/start`, `${WORKER}/deploy`, `${JOBS}/start`, `${JOBS}/deploy`]) {
        const refused = await api(path, "POST");
        expect(refused.status).toBe(409);
        // The interface says it in its own words, with the name of the service to look at.
        expect(apiErrorOf(refused as never)).toMatchObject({
          code: "undo_unfinished_elsewhere",
          params: { service: "web" },
        });
      }
      expect((await run("/projects/shop/services/front/deploy")).status).toBe("succeeded");

      expect((await waitFor((await revert(id)).body.id)).status).toBe("succeeded");
      expect([await statusOf(WORKER), await statusOf(JOBS)]).toEqual(["running", "running"]);
      expect((await run(`${WORKER}/deploy`)).status).toBe("succeeded");
    });

    it("has nothing new run on it either, that was not there when it was left so", async () => {
      const LATE = "/projects/shop/services/late";
      const id = await leaveHalfWay();
      await api("/projects/shop/services", "POST", { name: "late" });
      await api(`${LATE}/source`, "PUT", { image: OLD });
      await api(`${LATE}/environment`, "PUT", { env: "TITLE=shop" });
      expect((await run(`${LATE}/deploy`)).status).toBe("succeeded");
      await api(`${LATE}/environment`, "PUT", { env: "DB_HOST=shop_db\nDB_NAME=app" });
      const version = (await swarm("shop_late"))?.version;
      const refused = await run(`${LATE}/deploy`);
      expect(refused.status).toBe("failed");
      expect(refused.error).toContain("before the last checked deployment of web");
      expect((await swarm("shop_late"))?.version).toBe(version);

      await api("/projects/shop/compose", "POST", { name: "jobs" });
      const content =
        "services:\n  queue:\n    image: redis:7-alpine\n    restart: always\n    environment:\n      DB_HOST: shop_db\n      DB_NAME: app\n";
      await api(`${JOBS}/compose/source`, "PUT", { type: "inline", content });
      expect((await run(`${JOBS}/deploy`, {})).error).toContain("before the last checked deployment of web");
      expect(await statusOf(JOBS)).not.toBe("running");

      // They took no part in it: neither keeps it from being finished.
      expect((await waitFor((await revert(id)).body.id)).status).toBe("succeeded");
      expect((await run(`${LATE}/deploy`)).status).toBe("succeeded");
      expect((await run(`${JOBS}/deploy`, {})).status).toBe("succeeded");
    });

    it("stays on the server that can finish it, with all that takes part in it", async () => {
      const add = async (name: string, env: string) => {
        await api("/projects/shop/services", "POST", { name });
        await api(`/projects/shop/services/${name}/source`, "PUT", { image: OLD });
        await api(`/projects/shop/services/${name}/environment`, "PUT", { env });
        expect((await run(`/projects/shop/services/${name}/deploy`)).status).toBe("succeeded");
      };
      const inTheWay = async (service?: string) => {
        const ctx = { log: () => {}, signal: new AbortController().signal };
        const { blockers } = await surveyProject(context.deps, { project: "shop", service }, ctx);
        return blockers.map(({ code, service, params }) => [code, service, params.undoing]);
      };
      await add("worker", "DB_HOST=shop_db\nDB_NAME=app");
      await add("front", "TITLE=shop");
      const id = await leaveHalfWay();

      // Once for all of them.
      const unsettled = ["restore_unresolved", "db", undefined];
      expect(await inTheWay()).toEqual([unsettled, ["undo_unfinished", "db", "web"]]);
      expect(await inTheWay("db")).toEqual([unsettled, ["undo_unfinished", "db", "web"]]);
      expect(await inTheWay("web")).toEqual([["undo_unfinished", "web", "web"]]);
      expect(await inTheWay("worker")).toEqual([["undo_unfinished", "worker", "web"]]);
      expect(await inTheWay("front")).toEqual([]);

      expect((await waitFor((await revert(id)).body.id)).status).toBe("succeeded");
      expect(await inTheWay()).toEqual([]);
    });
  });
});

describe("the databases a service names", () => {
  const words = (mentions: Record<string, string>, command: string | null = null) => {
    const said = Object.entries(mentions).map(([key, value]) => ({ key, value }));
    const all = command === null ? said : [...said, { key: null, value: command }];
    return [...databaseWords(all, { spec: { mounts: [] } } as unknown as ServiceRecord)];
  };

  it("are read from what is called after a database, and from commands", () => {
    expect(words({ DB_NAME: "shop", MYSQL_DATABASE: "crm", TITLE: "app" })).toEqual(["shop", "crm"]);
    expect(words({ DATABASE_URL: "postgres://app:app@db:5432/shop?schema=main" })).toEqual([
      "shop",
      "schema",
      "main",
    ]);
    expect(words({}, "drush --db=shop")).toContain("shop");
  });

  it.each([
    "PGDATABASE",
    "DBNAME",
    "MYSQLDATABASE",
    "CRM_DB",
    "dbName",
    "ConnectionStrings__Default",
    "CONNECTION_STRING",
    "DATA_SOURCE_NAME",
  ])("are read from %s", (name) => {
    expect(words({ [name]: "crm" })).toEqual(["crm"]);
  });

  it("are read from the address of a database, whatever the variable is called", () => {
    expect(words({ STORE: "postgresql+asyncpg://app:app@db/shop" })).toEqual(["shop"]);
    expect(words({ MAIN_HOST: "jdbc:mysql://db:3306/shop" })).toEqual(["shop"]);
    // One that Postgres made by itself counts when it is where the address leads.
    expect(words({ DATABASE_URL: "postgres://postgres:secret@db/postgres" })).toEqual(["postgres"]);
  });

  it("are never its account, its host, its engine or the scheme of its address", () => {
    expect(words({ DB_USER: "app", DB_HOST: "shop", DB_DRIVER: "mysql", DB_PASSWORD: "crm" })).toEqual([]);
    expect(words({ DB_VENDOR: "crm", DB_SERVER: "shop", DB_SSLMODE: "app", KC_DB: "postgres" })).toEqual([]);
    expect(words({ MONGO_URL: "mongodb://root:secret@mongo:27017" })).toEqual([]);
  });

  it("are no word of a site's address, of a folder or of a cache", () => {
    const elsewhere = { APP_URL: "https://shop.example/app", REDIS_URL: "redis://cache:6379/crm" };
    expect(words(elsewhere, "cd /app && node shop.js")).toEqual([]);
    expect(words({ DB_ADMIN_PAGE: "https://admin.example/?db=crm" })).toEqual([]);
  });

  it("are read from the files it is given", () => {
    const read = (content: string) => {
      const mount = { type: "file", mountPath: "/app/settings.php", content };
      return [...databaseWords([], { spec: { mounts: [mount] } } as unknown as ServiceRecord)];
    };
    expect(read("$db['database'] = 'shop';")).toContain("shop");
    expect(read("location /shop { root /app; }")).toEqual([]);
  });
});

describe("what a checked deployment looks after", () => {
  const FRONT = "/projects/shop/services/front";
  const nothing = { databases: null, fronts: [] };

  it("is the pages of its fronts too, each with its own", async () => {
    await deploy();
    await api("/projects/shop/services", "POST", { name: "front" });
    await api(`${FRONT}/source`, "PUT", { image: OLD });
    expect((await settings({ ...nothing, fronts: ["front"] })).status).toBe(200);
    // One that was never deployed has nothing to show yet, and holds nothing up.
    expect((await check()).status).toBe("succeeded");
    expect((await newest()).pages.compared).toBe(1);

    await run(`${FRONT}/deploy`);
    const own = { ...defaultSiteTestSettings, paths: ["/", "/news"] };
    expect((await api(`${FRONT}/tests/settings`, "PUT", own)).status).toBe(200);
    const { id } = await check();
    const { views, pages } = await detailOf(id);
    expect(pages).toEqual({ compared: 3, worse: 0 });
    expect(new Set(views.map(({ service, path }) => `${service} ${path}`))).toEqual(
      new Set(["web /", "front /", "front /news"]),
    );
    expect(views.find(({ service }) => service === "front")?.before.picture).toMatch(/^before-1-page-/);
  });

  it("undoes it for a page of a front, and names which one", async () => {
    await deploy();
    await api("/projects/shop/services", "POST", { name: "front" });
    await api(`${FRONT}/source`, "PUT", { image: OLD });
    await run(`${FRONT}/deploy`);
    await settings({ ...nothing, fronts: ["front"] });
    // The service's own site, then its front, at each look.
    show((look) => (look === 4 || look === 5 ? [{ status: 502 }] : [{}]));
    const action = await check({ tag: "1.27" });
    expect(action.error).toBe("1 of 2 pages got worse: front /. Version 1 runs again.");
  });

  it("says which front has no page any more, and goes on without it", async () => {
    await api("/projects/shop/services", "POST", { name: "front" });
    await deploy();
    expect((await settings({ databases: null, fronts: ["front"] })).status).toBe(200);
    const action = await check({ tag: "1.27" });
    expect(action.status).toBe("succeeded");
    expect(action.log).toContain("front has no page to look at");
  });

  it("is refused when it names what the project does not have", async () => {
    const answer = await settings({ databases: ["nowhere"], fronts: ["web"] });
    expect(answer.status).toBe(400);
    expect(apiErrorOf(answer as never).fields).toEqual({
      databases: "This project has no database called nowhere",
      fronts: "This project has no other service called web",
    });
    expect((await settings({ databases: ["a", "a"], fronts: [] })).status).toBe(400);
    expect((await state()).settings).toEqual(nothing);
  });

  it("follows the service to its new name and its copies, with what it did", async () => {
    await deploy();
    await api("/projects/shop/services", "POST", { name: "front" });
    await settings({ databases: [], fronts: ["front"] });
    const { id } = await check();
    await run(`${WEB}/stop`);
    const names = { projectName: "shop", name: "site" };
    expect((await api(`${WEB}/rename`, "POST", names)).status).toBe(200);
    const renamed = await api<CheckedDeploysDocument>("/projects/shop/services/site/checked-deploys");
    expect(renamed.body.settings).toEqual({ databases: [], fronts: ["front"] });
    expect(renamed.body.items.map((item) => item.id)).toEqual([id]);

    const copied = await api<ActionEntry>("/projects/shop/duplicate", "POST", {
      name: "copy",
      deploy: false,
    });
    expect(copied.status).toBe(202);
    expect((await waitFor(copied.body.id)).status).toBe("succeeded");
    const target = { projectName: "copy", serviceName: "site" };
    expect(readCheckedSettings(context.deps.db, target)).toEqual({ databases: [], fronts: ["front"] });
    const copy = await api<CheckedDeploysDocument>("/projects/copy/services/site/checked-deploys");
    expect(copy.body.items).toEqual([]);
  });

  it("says which one nobody saw to its end, after the panel stopped", async () => {
    await deploy();
    const { id } = await check({ tag: "1.27" });
    const { record } = findCheckedDeploy(
      context.deps.db,
      { projectName: "shop", serviceName: "web" },
      id,
    ) as {
      record: CheckedDeployRecord;
    };
    const leave = (name: string, replaced: boolean, after: number) =>
      insertCheckedDeploy(context.deps.db, {
        id: name,
        projectName: "shop",
        serviceName: "web",
        status: "running",
        record: { ...record, release: null, internal: { ...record.internal, replaced } },
        actorEmail: null,
        startedAt: new Date(Date.now() + after),
        finishedAt: null,
      });
    leave("before the switch", false, 1000);
    leave("after it", true, 2000);
    interruptLeftOver(context.deps.db, new Date());
    const detail = "The panel stopped in the middle of it.";
    const [after, before] = (await state()).items;
    expect(after).toMatchObject({ id: "after it", status: "interrupted", detail, canRevert: false });
    // It had not touched anything yet: there is nothing to look at.
    expect(before).toMatchObject({ id: "before the switch", status: "failed", detail, canRevert: false });
    expect(after?.finishedAt).not.toBeNull();
  });
});

describe("when it can't be deployed with a check", () => {
  const why = async () => {
    const { unavailable } = await state();
    return [unavailable, (await refusal(start())).code];
  };

  it("says what is missing", async () => {
    expect(await why()).toEqual(["not_deployed", "service_not_deployed"]);
    await deploy();
    expect((await state()).unavailable).toBeNull();
    await run(`${WEB}/stop`);
    expect(await why()).toEqual(["stopped", "service_stopped"]);
    await run(`${WEB}/start`);
    const { domains } = (await api<DomainList>(`${WEB}/domains`)).body;
    for (const { id } of domains) {
      await api(`${WEB}/domains/${id}`, "DELETE");
    }
    expect(await why()).toEqual(["no_domain", "no_domain"]);
  });

  it("refuses what could be deployed and never undone", async () => {
    await deploy();
    const volume = { type: "volume", name: "uploads", mountPath: "/data" };
    expect((await api(`${WEB}/storage/mounts`, "POST", volume)).status).toBe(201);
    expect(await refusal(start())).toEqual({ status: 409, code: "volumes_changed" });
    await deploy();
    expect((await start()).status).toBe(202);
  });

  it("refuses when the version that runs could not come back", async () => {
    await deploy();
    const [active] = (await api<ReleaseList>(`${WEB}/releases`)).body.items;
    await context.docker.removeImage(active?.imageId as string);
    const refused = await start({ tag: "1.27" });
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused as never).code).toBe("no_way_back");
  });

  it("refuses a service that reaches the server, when nobody who may let its scripts run saved them", async () => {
    const operator = as(
      await signInMember(context.app, admin, "operator@example.com", [{ project: "shop", role: "operator" }]),
    );
    const script = { name: "caches", script: "echo done", runAfterDeploy: true };
    expect((await operator(`${WEB}/scripts`, "POST", script)).status).toBe(201);
    const shared = { type: "bind", hostPath: "/srv/shared", mountPath: "/shared" };
    expect((await api(`${WEB}/storage/mounts`, "POST", shared)).status).toBe(201);
    await deploy();
    const refused = await start();
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused as never)).toMatchObject({
      code: "script_needs_administrator",
      params: { script: "caches" },
    });
    // Neither a tag nor a way back is an operator's to choose there.
    expect((await operator(`${WEB}/checked-deploys`, "POST", { tag: "1.27" })).status).toBe(403);
  });

  it("refuses a second one for as long as the first runs", async () => {
    await deploy();
    let resume = () => {};
    show((look) =>
      look === 1
        ? new Promise<void>((resolve) => {
            resume = resolve;
          })
        : undefined,
    );
    const { body } = await start({ tag: "1.27" });
    await until(() => looks() === 1, "the first look");
    expect(await refusal(start())).toEqual({ status: 409, code: "checked_deploy_running" });
    resume();
    expect((await waitFor(body.id)).status).toBe("succeeded");
    expect((await check()).status).toBe("succeeded");
  });

  it("takes a tag, never another image, and none for a service built from its code", async () => {
    await deploy();
    for (const tag of ["", "other/image:1", "1.27@sha256:abc", "-x"]) {
      expect((await start({ tag })).status).toBe(400);
    }
    await api(`${WEB}/source`, "PUT", {
      type: "git",
      url: "https://git.example/shop.git",
      ref: "main",
      path: "/",
      build: null,
    });
    expect((await state()).takesTag).toBe(false);
    expect((await start({ tag: "1.27" })).status).toBe(400);
  });

  it("is for whoever may deploy the service", async () => {
    await deploy();
    const { id } = await check({ tag: "1.27" });
    const member = (email: string, role: "viewer" | "operator") =>
      signInMember(context.app, admin, email, [{ project: "shop", role }]);
    const [viewer, operator] = [
      as(await member("viewer@example.com", "viewer")),
      as(await member("operator@example.com", "operator")),
    ];
    const none = { databases: null, fronts: [] };
    expect((await viewer(`${WEB}/checked-deploys`)).status).toBe(403);
    expect((await viewer(`${WEB}/checked-deploys`, "POST", {})).status).toBe(403);
    expect((await viewer(`${WEB}/checked-deploys/settings`, "PUT", none)).status).toBe(403);
    expect((await viewer(`${WEB}/checked-deploys/${id}/revert`, "POST", { confirm: "web" })).status).toBe(
      403,
    );

    expect((await operator(`${WEB}/checked-deploys/settings`, "PUT", none)).status).toBe(200);
    const accepted = await operator<ActionEntry>(`${WEB}/checked-deploys`, "POST", { tag: "1.28" });
    expect(accepted.status).toBe(202);
    expect((await waitFor(accepted.body.id)).status).toBe("succeeded");
    expect(await newest()).toMatchObject({ actorEmail: "operator@example.com", tag: "1.28" });
  });
});

describe("the name of an image under another tag", () => {
  it.each([
    ["nginx", "nginx:2"],
    ["nginx:1.26", "nginx:2"],
    ["nginx:1.26@sha256:0000", "nginx:2"],
    ["nginx@sha256:0000", "nginx:2"],
    ["registry.example:5000/shop/web", "registry.example:5000/shop/web:2"],
    ["registry.example:5000/shop/web:1", "registry.example:5000/shop/web:2"],
  ])("keeps the repository of %s", (image, expected) => {
    expect(withTag(image, "2")).toBe(expected);
  });
});
