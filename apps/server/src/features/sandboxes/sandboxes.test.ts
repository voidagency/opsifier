import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ActionEntry,
  type ActionPage,
  defaultNotificationEvents,
  type ProjectSummary,
  type Sandbox,
  type SandboxList,
  type SandboxModel,
} from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { actions } from "../../core/db/schema";
import { apiErrorOf, call, TEST_ORIGIN, type TestContext } from "../../testing/harness";
import * as imports from "../data-import/files";
import { type DatabaseTestContext, setupDatabaseTests } from "../databases/testing";
import { insertChannel, listDeliveries } from "../notifications/repo";
import * as notifications from "../notifications/service";
import { writeEnvironment } from "../pipeline/repo";
import * as copying from "../project-duplicate/copy";
import * as duplicating from "../project-duplicate/service";
import { noteCapacityReading } from "../project-expiry/capacity";
import { sweepNow } from "../project-expiry/service";
import { findProject } from "../projects/repo";
import { listRetainedVolumes } from "../retained-volumes/repo";
import { listSchedulesOf } from "../service-tabs/scripts/repo";
import { findService, listServiceRecords, saveRuntimeUncertain, saveServiceSpec } from "../services/repo";
import type { AppServiceSpec } from "../services/spec";
import { noteDisks } from "./disks";
import { assertFits } from "./fit";
import { addSandbox, findSandbox, liveSandboxes } from "./repo";
import { settleSandboxes } from "./service";
import {
  endless,
  eventually,
  holder,
  leaveTraces,
  letMake,
  type Send,
  sandboxKey,
  sandboxOnceMade,
  tracesLeft,
  untilGone,
} from "./testing";

const MODEL = "shop";
const IMAGE = "traefik/whoami:v1.10";
const HOUR = 3_600_000;

let suite: DatabaseTestContext;
let context: TestContext;

const db = () => context.deps.db;

async function app(project: string, name = "web"): Promise<void> {
  expect((await suite.api(`/projects/${project}/services`, "POST", { name })).status).toBe(201);
  await suite.api(`/projects/${project}/services/${name}/source`, "PUT", { image: IMAGE });
  expect((await suite.run(`/projects/${project}/services/${name}/deploy`)).status).toBe("succeeded");
}

/** Changes what the panel keeps of a service, as its tabs do one by one. */
function change(project: string, name: string, part: Partial<AppServiceSpec>): void {
  const service = findService(db(), project, name);
  if (service === undefined) {
    throw new Error(`No service ${project}/${name}`);
  }
  saveServiceSpec(db(), project, name, { ...service.spec, ...part }, new Date());
}

const volume = (name: string, mountPath: string) => ({ type: "volume" as const, name, mountPath });

beforeEach(async () => {
  suite = await setupDatabaseTests();
  ({ context } = suite);
  await app(MODEL);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await suite.close();
});

describe("a sandbox", () => {
  let program: Send;

  beforeEach(async () => {
    program = await letMake(suite, MODEL);
  });

  const read = async (id: string) => (await program<Sandbox>(`/sandboxes/${id}`)).body;

  it("is a copy of its model on a closed network, for a program to work in until its time", async () => {
    const made = await sandboxOnceMade(program, { model: MODEL });

    expect(made).toMatchObject({
      project: "shop-sandbox-1",
      model: MODEL,
      state: "ready",
      error: null,
      madeBy: "tries",
      endedAt: null,
      services: [{ name: "web", type: "app", status: "running" }],
    });
    const project = findProject(db(), made.project);
    expect(project).toMatchObject({ closedNetwork: true, expiryDeletesVolumes: true });
    expect(project?.expiresAt?.getTime()).toBe(Date.parse(made.createdAt) + 4 * HOUR);
    expect((await context.docker.inspectNetwork("opsifier-shop-sandbox-1"))?.internal).toBe(true);
    expect((await context.docker.inspectNetwork("opsifier-shop-sandbox-1_proxy"))?.internal).toBe(true);
    const { body } = await suite.api<ProjectSummary>(`/projects/${made.project}`);
    expect(body).toMatchObject({ sandboxOf: MODEL, closedNetwork: true });
    expect((await suite.api<ProjectSummary>(`/projects/${MODEL}`)).body).not.toHaveProperty("sandboxOf");
  });

  it("holds each service to the limits of its model, and runs none of its scripts by itself", async () => {
    await app(MODEL, "small");
    change(MODEL, "small", {
      resources: { memoryLimit: 128, memoryReservation: 64, cpuLimit: 0, cpuReservation: 3 },
      scripts: [
        {
          name: "nightly",
          script: "echo night",
          maxDurationSeconds: 60,
          overlap: "skip",
          runAfterDeploy: false,
          schedule: { cron: "0 * * * *", timeZone: "UTC" },
          savedBy: null,
        } as never,
      ],
    });
    await app(MODEL, "large");
    change(MODEL, "large", {
      resources: { memoryLimit: 4096, memoryReservation: 1024, cpuLimit: 8, cpuReservation: 0 },
    });
    await app(MODEL, "many");
    const { deploy } = (findService(db(), MODEL, "many") as unknown as { spec: AppServiceSpec }).spec;
    change(MODEL, "many", { deploy: { ...deploy, replicas: 3 } });
    await suite.api(`/sandboxes/models/${MODEL}`, "PUT", { memoryMb: 512, cpus: 0.5 });
    const checked = { paths: ["/"], suiteFolder: null, afterDeploy: true };
    expect((await suite.api(`/projects/${MODEL}/services/web/tests/settings`, "PUT", checked)).status).toBe(
      200,
    );

    const { project } = await sandboxOnceMade(program, { model: MODEL });

    const resources = Object.fromEntries(
      listServiceRecords(db(), project).map(({ name, spec }) => [name, spec.resources]),
    );
    expect(resources).toEqual({
      web: { memoryLimit: 512, memoryReservation: 0, cpuLimit: 0.5, cpuReservation: 0 },
      small: { memoryLimit: 128, memoryReservation: 64, cpuLimit: 0.5, cpuReservation: 0.5 },
      large: { memoryLimit: 512, memoryReservation: 512, cpuLimit: 0.5, cpuReservation: 0 },
      many: { memoryLimit: 512, memoryReservation: 0, cpuLimit: 0.5, cpuReservation: 0 },
    });
    // They are those of a container, and there is one for each service.
    const many = (await context.docker.inspectService(`${project}_many`))?.spec.Mode;
    expect(many).toEqual({ Replicated: { Replicas: 1 } });
    const limits = (await context.docker.inspectService(`${project}_web`))?.spec.TaskTemplate.Resources;
    expect(limits?.Limits).toMatchObject({ MemoryBytes: 512 * 1024 * 1024, NanoCPUs: 500_000_000 });
    // It is there for a program to run, and no clock does.
    expect(findService(db(), project, "small")?.spec.scripts).toMatchObject([
      { name: "nightly", schedule: null },
    ]);
    expect(listSchedulesOf(db(), { projectName: project, serviceName: "small" })).toEqual([]);
    // Nor are its pages opened after each deployment, for nobody.
    const { body } = await program<{ settings: unknown }>(`/projects/${project}/services/web/tests`);
    expect(body.settings).toMatchObject({ afterDeploy: false });
    expect(findService(db(), MODEL, "small")?.spec.resources.memoryReservation).toBe(64);
  });

  it("goes when it is asked to, and leaves nothing", async () => {
    change(MODEL, "web", { mounts: [volume("files", "/data")] });
    expect((await suite.run(`/projects/${MODEL}/services/web/deploy`)).status).toBe("succeeded");
    const { id, project } = await sandboxOnceMade(program, { model: MODEL });
    const volumes = async () => (await context.docker.listVolumes()).map(({ name }) => name);
    expect((await volumes()).filter((name) => name.startsWith(project))).toHaveLength(1);

    const ended = await program<Sandbox>(`/sandboxes/${id}`, "DELETE");
    expect(ended.status).toBe(202);
    expect(["ending", "ended"]).toContain(ended.body.state);
    // Asked again, it goes on, and says the same.
    expect((await program<Sandbox>(`/sandboxes/${id}`, "DELETE")).status).toBe(202);
    await eventually(
      () => read(id),
      ({ state }) => state === "ended",
    );

    expect(await read(id)).toMatchObject({ state: "ended", error: null, services: [] });
    expect(findProject(db(), project)).toBeUndefined();
    expect(await context.docker.inspectService(`${project}_web`)).toBeNull();
    expect(await context.docker.inspectNetwork(`opsifier-${project}`)).toBeNull();
    expect(await context.docker.inspectNetwork(`opsifier-${project}_proxy`)).toBeNull();
    expect((await volumes()).filter((name) => name.startsWith(project))).toEqual([]);
    expect(listRetainedVolumes(db()).filter(({ projectName }) => projectName === project)).toEqual([]);
    // The model is as it was, files included.
    expect((await volumes()).filter((name) => name.startsWith("shop_"))).toHaveLength(1);
    const { body } = await program<SandboxList>("/sandboxes");
    expect(body).toMatchObject({ held: 0, sandboxes: [{ id, state: "ended" }] });
    const log = (await suite.api<ActionPage>(`/actions?type=sandbox.end`)).body.items;
    expect(log).toMatchObject([{ title: `Remove the sandbox ${project}`, origin: "api_key" }]);
    context.advance(25 * HOUR);
    settleSandboxes(context.deps);
    expect((await program<SandboxList>("/sandboxes")).body.sandboxes).toEqual([]);
  });

  it("goes by itself at its time, without a word to anybody", async () => {
    const told = vi.spyOn(notifications, "emitEvent");
    const { id, project } = await sandboxOnceMade(program, { model: MODEL, hours: 1 });

    context.advance(HOUR + 1000);
    expect((await program<SandboxList>("/sandboxes")).body.sandboxes).toMatchObject([{ state: "ending" }]);
    await untilGone(context, id);

    expect(findProject(db(), project)).toBeUndefined();
    expect(findSandbox(db(), id)).toMatchObject({ error: null });
    expect(told).not.toHaveBeenCalled();
  });

  it("waits for nothing that a program does there once its time has come", async () => {
    const { id, project } = await sandboxOnceMade(program, { model: MODEL, hours: 1 });
    const web = `/projects/${project}/services/web`;
    const begun = [endless(context.deps, project).id];
    for (const path of [`${web}/restart`, `${web}/restart`]) {
      const asked = await program<ActionEntry>(path, "POST");
      expect(asked.status).toBe(202);
      begun.push(asked.body.id);
    }

    context.advance(HOUR + 1000);
    // From then on it begins nothing more, and is told where the sandbox stands.
    expect((await program(`${web}/restart`, "POST")).status).toBe(404);
    expect((await program(web)).status).toBe(404);
    expect((await read(id)).state).toBe("ending");
    await untilGone(context, id);

    expect(findProject(db(), project)).toBeUndefined();
    for (const one of begun) {
      expect((await suite.api<ActionEntry>(`/actions/${one}`)).body.status).toBe("cancelled");
    }
  });

  it("goes on with its end as soon as what a program did there has stopped", async () => {
    const { id, project } = await sandboxOnceMade(program, { model: MODEL });
    endless(context.deps, project);

    // Nothing here goes through the minutes: each step follows from the end of the one before.
    expect((await program(`/sandboxes/${id}`, "DELETE")).status).toBe(202);
    await eventually(
      () => findProject(db(), project),
      (row) => row === undefined,
    );
    expect(findProject(db(), project)).toBeUndefined();
  });

  it("doesn't stop its own removal, which goes on for longer than the panel takes to look again", async () => {
    const { id, project } = await sandboxOnceMade(program, { model: MODEL });
    const remove = context.docker.removeService.bind(context.docker);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(context.docker, "removeService").mockImplementation(async (name) => {
      await held;
      return remove(name);
    });
    const removals = () =>
      db()
        .select()
        .from(actions)
        .all()
        .filter(({ type, projectName }) => type === "service.destroy" && projectName === project)
        .map(({ status, origin }) => [origin, status]);

    // Asked for by the program, so the work is its own, which is what is stopped in a sandbox that goes.
    expect((await program(`/sandboxes/${id}`, "DELETE")).status).toBe(202);
    await eventually(removals, ([first]) => first?.[1] === "running");
    for (let pass = 0; pass < 3; pass += 1) {
      await sweepNow(context.deps);
    }
    expect(removals()).toEqual([["api_key", "running"]]);

    release();
    await untilGone(context, id);
    expect(removals()).toEqual([["api_key", "succeeded"]]);
  });

  it("waits for what a person began there, as any project with a date does", async () => {
    const { id, project } = await sandboxOnceMade(program, { model: MODEL, hours: 1 });
    const work = endless(context.deps, project, "person");
    const status = async () => (await suite.api<ActionEntry>(`/actions/${work.id}`)).body.status;

    context.advance(HOUR + 1000);
    for (let pass = 0; pass < 3; pass += 1) {
      await sweepNow(context.deps);
    }
    expect(await status()).toBe("running");
    expect(listServiceRecords(db(), project)).toHaveLength(1);

    context.deps.actions.cancel(work.id);
    await untilGone(context, id);
    expect(findProject(db(), project)).toBeUndefined();
  });

  it("leaves nothing of what its services printed, or were given, to the next one of its name", async () => {
    const { id, project } = await sandboxOnceMade(program, { model: MODEL });
    leaveTraces(context.deps, [MODEL, project]);
    const both = [MODEL, project];
    expect(tracesLeft(context.deps)).toEqual({ lines: both, cursors: both, restores: both });

    await program(`/sandboxes/${id}`, "DELETE");
    await untilGone(context, id);
    expect(tracesLeft(context.deps)).toEqual({ lines: [MODEL], cursors: [MODEL], restores: [MODEL] });
  });

  it("has nobody told of what is deployed in it", async () => {
    insertChannel(db(), {
      id: "ops",
      name: "ops",
      type: "webhook",
      config: { type: "webhook" },
      events: { ...defaultNotificationEvents, deploy: true },
      createdAt: new Date(context.deps.now()),
      updatedAt: new Date(context.deps.now()),
    } as Parameters<typeof insertChannel>[1]);
    notifications.startNotifications(context.deps);
    const { project } = await sandboxOnceMade(program, { model: MODEL });
    expect((await suite.run(`/projects/${project}/services/web/deploy`)).status).toBe("succeeded");
    expect(listDeliveries(db())).toEqual([]);

    expect((await suite.run(`/projects/${MODEL}/services/web/deploy`)).status).toBe("succeeded");
    expect(listDeliveries(db()).map(({ title }) => title)).toEqual(["Deployment of shop/web succeeded"]);
    notifications.stopNotifications(context.deps);
  });

  it("is refused past as many as the panel holds, and there is room again once one is gone", async () => {
    await suite.api("/sandboxes/settings", "PUT", { limit: 1 });
    const { id } = await sandboxOnceMade(program, { model: MODEL });

    const refused = await program("/sandboxes", "POST", { model: MODEL });
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused)).toMatchObject({ code: "sandbox_limit", params: { limit: 1, wait: "4 h" } });
    // A program waits by the clock, and not by words.
    const seconds = Number(refused.headers.get("retry-after"));
    expect(seconds).toBeGreaterThan(3 * 3600);
    expect(seconds).toBeLessThanOrEqual(4 * 3600);

    await program(`/sandboxes/${id}`, "DELETE");
    await untilGone(context, id);
    // The same address again, and the certificate that goes with it.
    expect((await sandboxOnceMade(program, { model: MODEL })).project).toBe("shop-sandbox-1");
  });

  it("is made once for a request, however many times it is sent", async () => {
    const asked = { model: MODEL, requestKey: "TICKET-12" };
    const answers = await Promise.all([1, 2, 3].map(() => program<Sandbox>("/sandboxes", "POST", asked)));
    expect(answers.map(({ status }) => status)).toEqual([202, 202, 202]);
    expect(new Set(answers.map(({ body }) => body.id)).size).toBe(1);
    const { id } = await sandboxOnceMade(program, asked);
    expect(id).toBe(answers[0]?.body.id);
    expect(liveSandboxes(db())).toHaveLength(1);

    await app("shop", "other");
    await suite.api("/projects", "POST", { name: "blog" });
    await app("blog");
    await suite.api("/sandboxes/models/blog", "PUT", {});
    const both = holder(context, await sandboxKey(suite.api, [MODEL, "blog"], "both"));
    // The same words of another key are another request.
    const other = await sandboxOnceMade(both, asked);
    expect(other.id).not.toBe(id);
    const reused = await both("/sandboxes", "POST", { ...asked, model: "blog" });
    expect([reused.status, apiErrorOf(reused).code]).toEqual([409, "key_reused"]);

    // Even once it has gone: whoever lost the answer finds what became of it, and nothing more is made.
    await program(`/sandboxes/${id}`, "DELETE");
    await untilGone(context, id);
    expect((await program<Sandbox>("/sandboxes", "POST", asked)).body).toMatchObject({ id, state: "ended" });
  });

  it("takes the next name when its own is taken, and one that fits when that is long", async () => {
    await suite.api("/projects", "POST", { name: "shop-sandbox-1" });
    expect((await sandboxOnceMade(program, { model: MODEL })).project).toBe("shop-sandbox-2");

    const name = "a-model-with-the-longest-name-there-is-x";
    expect((await suite.api("/projects", "POST", { name })).status).toBe(201);
    await app(name, "the-shop-window");
    await suite.api(`/sandboxes/models/${name}`, "PUT", {});
    const other = holder(context, await sandboxKey(suite.api, [name], "long"));
    const { project, state } = await sandboxOnceMade(other, { model: name });
    expect([project, state]).toEqual(["a-model-with-the-longest-name-sandbox-1", "ready"]);
  });

  it("takes the next name when a network that leads out still has its own", async () => {
    await context.docker.createNetwork({
      name: "opsifier-shop-sandbox-1",
      driver: "overlay",
      attachable: true,
    });

    const made = await sandboxOnceMade(program, { model: MODEL });
    expect(made).toMatchObject({ project: "shop-sandbox-2", state: "ready" });
  });

  it("takes the next name when somebody kept the files of the one that had its own", async () => {
    change(MODEL, "web", { mounts: [volume("files", "/data")] });
    await suite.run(`/projects/${MODEL}/services/web/deploy`);
    const { project } = await sandboxOnceMade(program, { model: MODEL });
    const kept = join(context.dataDir, "projects", project, "web", "volumes", "files", "theirs.txt");
    writeFileSync(kept, "theirs");
    expect((await suite.api(`/projects/${project}/expiry`, "DELETE")).status).toBe(200);
    expect((await suite.run(`/projects/${project}/services/web`, "DELETE", { confirm: "web" })).status).toBe(
      "succeeded",
    );
    expect((await suite.run(`/projects/${project}`, "DELETE", { confirm: project })).status).toBe(
      "succeeded",
    );

    const next = await sandboxOnceMade(program, { model: MODEL });

    expect(next).toMatchObject({ project: "shop-sandbox-2", state: "ready" });
    await program(`/sandboxes/${next.id}`, "DELETE");
    await untilGone(context, next.id);
    expect(readFileSync(kept, "utf8")).toBe("theirs");
  });

  it("is removed at once when it can't be made, and says why", async () => {
    change(MODEL, "web", { mounts: [volume("files", "/data")] });
    await suite.run(`/projects/${MODEL}/services/web/deploy`);
    vi.spyOn(copying, "copyVolume").mockRejectedValue(new Error("the disk gave up"));

    const made = await sandboxOnceMade(program, { model: MODEL });

    expect(made.state).toBe("failed");
    expect(made.error).toContain("the disk gave up");
    await untilGone(context, made.id);
    expect(findProject(db(), made.project)).toBeUndefined();
    expect(await read(made.id)).toMatchObject({ state: "failed", endedAt: expect.any(String) });
    expect(liveSandboxes(db())).toEqual([]);
  });

  it("waits for the one before it to be made, since copying weighs on all that the server runs", async () => {
    change(MODEL, "web", { mounts: [volume("files", "/data")] });
    await suite.run(`/projects/${MODEL}/services/web/deploy`);
    const { copyVolume } = copying;
    let goOn = () => {};
    const held = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    const copied = vi.spyOn(copying, "copyVolume").mockImplementation(async (...asked) => {
      await held;
      return copyVolume(...asked);
    });
    const [one, two] = [
      (await program<Sandbox>("/sandboxes", "POST", { model: MODEL })).body,
      (await program<Sandbox>("/sandboxes", "POST", { model: MODEL })).body,
    ];
    await eventually(
      () => copied.mock.calls.length,
      (count) => count > 0,
    );
    const statusOf = async ({ actionId }: Sandbox) =>
      (await suite.api<ActionEntry>(`/actions/${actionId}`)).body.status;
    expect([await statusOf(one), await statusOf(two)]).toEqual(["running", "queued"]);

    goOn();
    await eventually(
      () => read(two.id),
      ({ state }) => state !== "making",
    );
    expect([(await read(one.id)).state, (await read(two.id)).state]).toEqual(["ready", "ready"]);
  });

  it("can be ended while it is being made", async () => {
    change(MODEL, "web", { mounts: [volume("files", "/data")] });
    await suite.run(`/projects/${MODEL}/services/web/deploy`);
    vi.spyOn(copying, "copyVolume").mockImplementation(
      (_deps, _from, _to, _volume, ctx) =>
        new Promise((_, reject) => {
          ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true });
        }),
    );
    const asked = await program<Sandbox>("/sandboxes", "POST", { model: MODEL });
    expect(asked.body.state).toBe("making");

    await program(`/sandboxes/${asked.body.id}`, "DELETE");
    await untilGone(context, asked.body.id);

    expect(await read(asked.body.id)).toMatchObject({ state: "ended", error: null });
    expect(findProject(db(), asked.body.project)).toBeUndefined();
  });

  it("goes at once when it was ended before there was anything of it", async () => {
    const { duplicateProject } = duplicating;
    vi.spyOn(duplicating, "duplicateProject").mockImplementationOnce(async (...asked) => {
      const [being] = liveSandboxes(db());
      await program(`/sandboxes/${being?.id}`, "DELETE");
      return duplicateProject(...asked);
    });

    const { status, body } = await program<Sandbox>("/sandboxes", "POST", { model: MODEL });
    expect([status, body.state], JSON.stringify(body)).toEqual([202, "ending"]);
    await untilGone(context, body.id);
    expect(findProject(db(), body.project)).toBeUndefined();
  });

  it("is let go when the panel stopped before its project was made", async () => {
    const { id } = await sandboxOnceMade(program, { model: MODEL });
    const row = findSandbox(db(), id);
    addSandbox(db(), {
      id: "cut-short",
      projectName: "shop-sandbox-9",
      model: MODEL,
      tokenId: row?.tokenId ?? null,
      madeBy: "tries",
      createdAt: new Date(context.deps.now()),
      expiresAt: new Date(context.deps.now() + HOUR),
    });

    settleSandboxes(context.deps);

    expect(await read("cut-short")).toMatchObject({
      state: "failed",
      error: "The panel stopped before it was made.",
    });
    expect(liveSandboxes(db()).map((one) => one.id)).toEqual([id]);
  });

  it("goes when the panel stopped while it started a service of it, which nobody can vouch for", async () => {
    const { id, project, actionId } = await sandboxOnceMade(program, { model: MODEL });
    const error = "The panel restarted while this action was running.";
    db()
      .update(actions)
      .set({ status: "failed", error })
      .where(eq(actions.id, actionId ?? ""))
      .run();
    saveRuntimeUncertain(db(), project, "web", { reason: "interrupted", actionId: "gone" });

    settleSandboxes(context.deps);
    await untilGone(context, id);

    expect(await read(id)).toMatchObject({ state: "failed", error, services: [] });
    expect(findProject(db(), project)).toBeUndefined();
    expect(await context.docker.inspectService(`${project}_web`)).toBeNull();
  });

  it("is followed no more from the moment the panel stops", async () => {
    const { project } = await sandboxOnceMade(program, { model: MODEL });
    const warned = vi.spyOn(context.deps.logger, "warn");
    // The panel goes as an Action ends, which is when the next step of a sandbox would be looked for.
    const stopped = new Promise<void>((resolve) => {
      context.deps.actions.onFinished(() => resolve(context.close()));
    });
    expect((await program(`/projects/${project}/services/web/restart`, "POST")).status).toBe(202);
    await stopped;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(warned).not.toHaveBeenCalled();
  });

  it("is an ordinary project from the day somebody keeps it, and no key's any more", async () => {
    const { id, project } = await sandboxOnceMade(program, { model: MODEL });
    expect((await suite.api(`/projects/${project}/expiry`, "DELETE")).status).toBe(200);

    expect((await suite.api<Sandbox>(`/sandboxes/${id}`)).body.state).toBe("ended");
    expect((await program(`/projects/${project}`)).status).toBe(404);
    expect((await suite.api<ProjectSummary>(`/projects/${project}`)).body).not.toHaveProperty("sandboxOf");
    context.advance(100 * HOUR);
    settleSandboxes(context.deps);
    expect(findProject(db(), project)).toBeDefined();
  });

  it("is nobody's to remove from the moment somebody keeps it, its program's included", async () => {
    const { id, project } = await sandboxOnceMade(program, { model: MODEL });
    // Nothing has gone through the sandboxes since: the minute that does is still to come.
    expect((await suite.api(`/projects/${project}/expiry`, "DELETE")).status).toBe(200);
    expect((await program(`/projects/${project}`)).status).toBe(404);

    const ended = await program<Sandbox>(`/sandboxes/${id}`, "DELETE");
    expect(ended.body).toMatchObject({ state: "ended", error: null });
    await sweepNow(context.deps);
    expect(findProject(db(), project)).toMatchObject({ expiresAt: null, sandbox: null });
    expect(listServiceRecords(db(), project)).toHaveLength(1);
  });

  it("goes before the sites of a server that is about to be full", async () => {
    const { id, project } = await sandboxOnceMade(program, { model: MODEL });
    noteDisks(context.deps, [
      { server: "main", usedBytes: 94, totalBytes: 100 },
      { server: "another", usedBytes: 99, totalBytes: 100 },
    ]);
    settleSandboxes(context.deps);
    expect((await read(id)).state).toBe("ready");

    // What was seen a while ago says nothing of now.
    noteDisks(context.deps, [{ server: "main", usedBytes: 99, totalBytes: 100 }]);
    context.advance(5 * 60_000);
    settleSandboxes(context.deps);
    expect((await read(id)).state).toBe("ready");

    noteDisks(context.deps, [{ server: "main", usedBytes: 95, totalBytes: 100 }]);
    settleSandboxes(context.deps);
    expect(await read(id)).toMatchObject({
      state: "failed",
      error: "Its server has no room left, so it was removed.",
    });
    await untilGone(context, id);
    expect(findProject(db(), project)).toBeUndefined();
    expect(findProject(db(), MODEL)).toBeDefined();
  });

  it("is refused by a server under pressure, whether or not that holds others back", async () => {
    const reading = { at: context.deps.now(), memoryPercent: 91, cpuPercent: 5, diskPercent: 40 };
    const gate = { enabled: false, memoryPercent: 80, cpuPercent: 80, diskPercent: 80 };
    expect((await suite.api("/server/capacity-gate", "PUT", gate)).status).toBe(200);
    noteCapacityReading(context.deps, reading);

    const refused = await program("/sandboxes", "POST", { model: MODEL, requestKey: "TICKET-1" });
    expect([refused.status, apiErrorOf(refused).code]).toEqual([409, "capacity_exceeded"]);
    expect(liveSandboxes(db())).toEqual([]);

    // Nothing came of it, so the same request is as good as new.
    noteCapacityReading(context.deps, { ...reading, memoryPercent: 30 });
    expect((await sandboxOnceMade(program, { model: MODEL, requestKey: "TICKET-1" })).state).toBe("ready");
  });

  it("keeps no safety backup of the files a program puts in it", async () => {
    change(MODEL, "web", { mounts: [volume("files", "/data")] });
    await suite.run(`/projects/${MODEL}/services/web/deploy`);
    const { project } = await sandboxOnceMade(program, { model: MODEL });
    const imported = vi.spyOn(imports, "performFilesImport").mockResolvedValue(undefined as never);
    const query = "volumeName=files&confirm=files&fileName=code.tar.gz&safetyBackup=true";
    const send = (headers: Record<string, string>, cookie?: string) =>
      call(context.app, `/api/v1/projects/${project}/services/web/import/files/upload?${query}`, {
        method: "POST",
        rawBody: new Blob(["archive"]),
        cookie,
        origin: TEST_ORIGIN,
        headers: { "content-type": "application/octet-stream", ...headers },
      });
    const token = await sandboxKey(suite.api, [MODEL], "sender");
    const own = await sandboxOnceMade(holder(context, token), { model: MODEL });
    const sent = await call(
      context.app,
      `/api/v1/projects/${own.project}/services/web/import/files/upload?${query}`,
      {
        method: "POST",
        rawBody: new Blob(["archive"]),
        headers: { "content-type": "application/octet-stream", authorization: `Bearer ${token}` },
      },
    );
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    await eventually(
      () => imported.mock.calls.length,
      (count) => count === 1,
    );
    expect(imported.mock.calls[0]?.[1]).toMatchObject({ safetyBackup: false });
    // A person gets what they ask for.
    expect((await send({}, suite.cookie)).status).toBe(202);
    await eventually(
      () => imported.mock.calls.length,
      (count) => count === 2,
    );
    expect(imported.mock.calls[1]?.[1]).toMatchObject({ safetyBackup: true });
  });
});

describe("what sandboxes follow", () => {
  const rules = (body: object) => suite.api("/sandboxes/settings", "PUT", body);

  it("starts off, and nothing is made until somebody turns it on", async () => {
    const { body } = await suite.api<SandboxList>("/sandboxes");
    expect(body).toEqual({
      rules: { on: false, limit: 3, defaultHours: 4, maxHours: 24 },
      held: 0,
      models: [],
      sandboxes: [],
    });
    expect((await suite.api(`/sandboxes/models/${MODEL}`, "PUT", {})).status).toBe(200);
    const program = holder(context, await sandboxKey(suite.api, [MODEL]));

    const refused = await program("/sandboxes", "POST", { model: MODEL });
    expect([refused.status, apiErrorOf(refused).code]).toEqual([409, "sandboxes_off"]);
    expect(findProject(db(), "shop-sandbox-1")).toBeUndefined();
  });

  it("changes what is sent, says so, and keeps to what makes sense", async () => {
    expect((await rules({ on: true, maxHours: 72 })).body).toEqual({
      on: true,
      limit: 3,
      defaultHours: 4,
      maxHours: 72,
    });
    expect(apiErrorOf(await rules({ defaultHours: 24, maxHours: 8 })).fields).toEqual({
      defaultHours: "At most 8, the longest that can be asked for",
    });
    for (const wrong of [{}, { limit: 0 }, { limit: 21 }, { maxHours: 73 }, { hours: 2 }]) {
      expect([wrong, (await rules(wrong)).status]).toEqual([wrong, 400]);
    }
    expect((await rules({ on: false })).status).toBe(200);
    const { items } = (await suite.api<ActionPage>("/actions?type=sandbox.settings")).body;
    expect(items.map(({ title }) => title)).toEqual([
      "Turn off the sandboxes: no other is made",
      "Turn on the sandboxes: 3 at once, for 4 h, at most 72 h",
    ]);
  });

  it("holds a request to the hours there are, and to the models of its key", async () => {
    const program = await letMake(suite, MODEL, { maxHours: 8 });
    expect(apiErrorOf(await program("/sandboxes", "POST", { model: MODEL, hours: 9 })).fields).toEqual({
      hours: "At most 8 hours on this panel",
    });
    await suite.api("/projects", "POST", { name: "blog" });
    await app("blog");
    await suite.api("/sandboxes/models/blog", "PUT", {});
    for (const model of ["blog", "nowhere"]) {
      const refused = await program("/sandboxes", "POST", { model });
      expect([model, refused.status, apiErrorOf(refused).code]).toEqual([
        model,
        404,
        "sandbox_model_unknown",
      ]);
    }
    expect((await program<SandboxList>("/sandboxes")).body.models.map(({ project }) => project)).toEqual([
      MODEL,
    ]);

    // Taken off the list, it is copied no more, and the key that names it is worth nothing for it.
    expect((await suite.api(`/sandboxes/models/${MODEL}`, "DELETE")).status).toBe(204);
    expect((await suite.api(`/sandboxes/models/${MODEL}`, "DELETE")).status).toBe(404);
    expect((await program("/sandboxes", "POST", { model: MODEL })).status).toBe(404);
  });

  it("lets a person make one as well, with no key at all", async () => {
    await letMake(suite, MODEL);
    const made = await sandboxOnceMade(suite.api, { model: MODEL, requestKey: "by-hand" });
    expect(made).toMatchObject({ state: "ready", madeBy: "admin@example.com" });
    const again = await suite.api<Sandbox>("/sandboxes", "POST", { model: MODEL, requestKey: "by-hand" });
    expect(again.body.id).toBe(made.id);
  });
});

describe("what a sandbox can be made of", () => {
  const choose = (project = MODEL) => suite.api<SandboxModel>(`/sandboxes/models/${project}`, "PUT", {});
  const problemOf = async (project = MODEL) => {
    const refused = await choose(project);
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused).code).toBe("sandbox_model_unfit");
    return apiErrorOf(refused).params;
  };

  it("is a project with services, on one server, that is no sandbox", async () => {
    expect((await choose("nowhere")).status).toBe(404);
    await suite.api("/projects", "POST", { name: "attic" });
    expect(await problemOf("attic")).toMatchObject({ problem: "empty" });

    expect((await choose()).body).toEqual({
      project: MODEL,
      memoryMb: 2048,
      cpus: 2,
      node: null,
      problem: null,
    });
    await suite.api("/sandboxes/settings", "PUT", { on: true });
    const { project } = await sandboxOnceMade(suite.api, { model: MODEL });
    expect(await problemOf(project)).toMatchObject({ problem: "sandbox" });
  });

  it("holds nothing in production, and stops being one as soon as it does", async () => {
    const program = await letMake(suite, MODEL);
    const { id: serviceId } = findService(db(), MODEL, "web") ?? {};
    writeEnvironment(
      db(),
      { projectName: MODEL, serviceId: serviceId ?? "" },
      "production",
      "admin@example.com",
      new Date(),
    );

    const refused = await program("/sandboxes", "POST", { model: MODEL });
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused)).toMatchObject({
      code: "sandbox_model_unfit",
      message: "shop can't be copied into a sandbox. web is in production.",
      params: { problem: "production", service: "web" },
    });
    const web = { name: "web", type: "app", reachesServer: false, outside: false };
    expect(() => assertFits(context.deps, MODEL, [web])).toThrow("web is in production.");
    expect((await suite.api<SandboxList>("/sandboxes")).body.models).toMatchObject([
      { problem: "production" },
    ]);
  });

  it("neither reaches the server, nor works in what is out of the project", async () => {
    const folder = { hostPath: "/srv/files", mountPath: "/data", acknowledgeRisk: true };
    change(MODEL, "web", { mounts: [{ type: "bind", ...folder }] });
    expect(await problemOf()).toMatchObject({ problem: "reaches_server", service: "web" });

    change(MODEL, "web", { mounts: [] });
    await suite.api(`/projects/${MODEL}/services/web/environment`, "PUT", {
      env: "DATABASE_URL=mysql://site:secret@db.example.com:3306/site",
    });
    const refused = await choose();
    expect(apiErrorOf(refused)).toMatchObject({
      code: "sandbox_model_unfit",
      params: { problem: "outside", service: "web" },
    });
    expect(JSON.stringify(refused.body)).not.toContain("secret");
  });

  it("holds nothing whose data a copy would not have", async () => {
    expect((await suite.api(`/projects/${MODEL}/compose`, "POST", { name: "stack" })).status).toBe(201);
    expect(await problemOf()).toMatchObject({ problem: "stack", service: "stack" });
  });

  it.each([
    ["a stack", { type: "compose" }, "stack"],
    ["a registry", { type: "registry" }, "registry"],
    ["what reaches the server", { reachesServer: true }, "reaches_server"],
    ["what works in data out of the project", { outside: true }, "outside"],
  ])("holds nothing of %s, for the server that runs it either", (_, part, problem) => {
    const web = { name: "web", type: "app", reachesServer: false, outside: false };
    expect(() => assertFits(context.deps, MODEL, [web])).not.toThrow();
    expect(() => assertFits(context.deps, MODEL, [web, { ...web, name: "other", ...part }])).toThrow(
      expect.objectContaining({
        code: "sandbox_model_unfit",
        params: { project: MODEL, problem, service: "other" },
      }),
    );
  });

  it("is looked at again each time, by the server that runs it", async () => {
    const program = await letMake(suite, MODEL);
    await suite.api(`/projects/${MODEL}/services/web/environment`, "PUT", {
      env: "DATABASE_URL=mysql://site:secret@db.example.com:3306/site",
    });
    const refused = await program("/sandboxes", "POST", { model: MODEL });
    expect(apiErrorOf(refused)).toMatchObject({
      code: "sandbox_model_unfit",
      params: { problem: "outside", service: "web" },
    });
    expect(liveSandboxes(db())).toEqual([]);
    expect(findProject(db(), "shop-sandbox-1")).toBeUndefined();
  });
});
