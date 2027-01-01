import type { ActionEntry, Sandbox, SandboxList, SandboxModel } from "@opsifier/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { actions } from "../../core/db/schema";
import { expiryRemoval } from "../../core/link/protocol";
import { apiErrorOf } from "../../testing/harness";
import { until } from "../../testing/nodes";
import { namesOnNodes } from "../nodes/directory";
import { findNodeByName } from "../nodes/repo";
import { noteCapacityReading } from "../project-expiry/capacity";
import { useShop } from "../project-move/shop-testing";
import { findProject } from "../projects/repo";
import { listRetainedVolumes } from "../retained-volumes/repo";
import { listServiceRecords } from "../services/repo";
import { noteDisks } from "./disks";
import { liveSandboxes } from "./repo";
import { settleSandboxes } from "./service";
import { endless, leaveTraces, letMake, type Send, sandboxOnceMade, tracesLeft } from "./testing";

const MODEL = "shop";
const COPY = "shop-sandbox-1";

describe("a sandbox of a project that runs on a node", () => {
  const shop = useShop();
  let program: Send;

  const api: Send = (path, method = "GET", body) => shop.servers.send(method, path, body);
  const dbOf = (server: string) => shop.servers.on(server).deps.db;
  const read = async (id: string) => (await program<Sandbox>(`/sandboxes/${id}`)).body;
  const closed = async (server: string, name: string) =>
    (await shop.servers.on(server).docker.inspectNetwork(name))?.internal;

  beforeEach(async () => {
    await shop.makeShop("south");
    program = await letMake({ context: shop.servers.context, api }, MODEL, { limit: 1 });
  });

  it("is made there, on a network of that server that leads nowhere", async () => {
    const made = await sandboxOnceMade(program, { model: MODEL });

    expect(made).toMatchObject({ project: COPY, state: "ready", error: null });
    // What a node says of its services reaches the panel a moment after what it did.
    const { services } = await until(
      () => read(made.id),
      (sandbox) => sandbox.services.every(({ status }) => status === "running"),
    );
    expect(services.map(({ name }) => name).sort()).toEqual(["db", "docs", "web"]);
    const { models } = (await program<SandboxList>("/sandboxes")).body;
    expect(models).toMatchObject([{ project: MODEL, node: "south", problem: null }]);
    expect(listServiceRecords(dbOf("main"), COPY)).toEqual([]);
    expect(findProject(dbOf("south"), COPY)).toMatchObject({ closedNetwork: true });
    expect(await closed("south", `opsifier-${COPY}`)).toBe(true);
    expect(await closed("south", `opsifier-${COPY}_proxy`)).toBe(true);
    for (const { name, spec } of listServiceRecords(dbOf("south"), COPY)) {
      expect([name, spec.resources]).toMatchObject([name, { memoryLimit: 2048, cpuLimit: 2 }]);
    }
    // Its data came along, from that server to that server.
    const loaded = shop.engineOf("south").imports.map(({ stdin }) => stdin.toString("utf8"));
    expect(loaded.join("")).toContain("from south");
    expect(findProject(dbOf("west"), COPY)).toBeUndefined();
  });

  it("answers its key there as it would here, and refuses it the same", async () => {
    await sandboxOnceMade(program, { model: MODEL });
    const web = `/projects/${COPY}/services/web`;

    const restart = await program<ActionEntry>(`${web}/restart`, "POST");
    expect(restart.status, JSON.stringify(restart.body)).toBe(202);
    await until(
      async () => (await program<ActionEntry>(`/actions/${restart.body.id}`)).body.status,
      (status) => status === "succeeded",
    );
    expect((await program(`${web}/scripts`)).status).toBe(200);
    expect((await program(`${web}/tests`)).status).toBe(200);
    const suite = await program(`${web}/tests/runs`, "POST", { kind: "suite", folder: "e2e" });
    expect([suite.status, apiErrorOf(suite).code]).toEqual([403, "sandbox_key"]);
    const deployed = await program(`${web}/deploy`, "POST");
    expect([deployed.status, apiErrorOf(deployed).code]).toEqual([403, "sandbox_key"]);
    expect((await program(`/projects/${MODEL}/services/web`)).status).toBe(404);
    expect((await program(`/projects/${MODEL}/services/web/restart`, "POST")).status).toBe(404);
  });

  it("goes with all it held there, and there is room for another", async () => {
    await api("/projects/shop/services/web/storage/mounts", "POST", {
      type: "volume",
      name: "uploads",
      mountPath: "/data",
    });
    await shop.servers.deploy("web");
    const { id } = await sandboxOnceMade(program, { model: MODEL });
    const { docker } = shop.servers.on("south");
    const volumes = async () =>
      (await docker.listVolumes()).map(({ name }) => name).filter((name) => name.startsWith(COPY));
    expect((await volumes()).length).toBeGreaterThan(0);
    const refused = await program("/sandboxes", "POST", { model: MODEL });
    expect(apiErrorOf(refused).code).toBe("sandbox_limit");

    expect((await program(`/sandboxes/${id}`, "DELETE")).status).toBe(202);
    await until(
      () => read(id),
      ({ state }) => state === "ended",
    );

    expect(findProject(dbOf("main"), COPY)).toBeUndefined();
    expect([...namesOnNodes(dbOf("main"), COPY)]).toEqual([]);
    await until(
      () => findProject(dbOf("south"), COPY),
      (project) => project === undefined,
    );
    expect(listServiceRecords(dbOf("south"), COPY)).toEqual([]);
    expect(await docker.inspectService(`${COPY}_web`)).toBeNull();
    expect(await volumes()).toEqual([]);
    expect(listRetainedVolumes(dbOf("south")).filter(({ projectName }) => projectName === COPY)).toEqual([]);
    expect(await docker.inspectNetwork(`opsifier-${COPY}`)).toBeNull();
    expect(await docker.inspectNetwork(`opsifier-${COPY}_proxy`)).toBeNull();
    expect((await sandboxOnceMade(program, { model: MODEL })).project).toBe(COPY);
  });

  it("waits for nothing a program does there, and leaves none of what it printed there", async () => {
    const { id } = await sandboxOnceMade(program, { model: MODEL });
    const south = shop.servers.on("south").deps;
    leaveTraces(south, [MODEL, COPY]);
    const work = endless(south, COPY);
    const web = `/projects/${COPY}/services/web`;
    const restart = await program<ActionEntry>(`${web}/restart`, "POST");
    expect(restart.status, JSON.stringify(restart.body)).toBe(202);
    // Nor does that server wait for it, should it have to restart into another version.
    expect(() => south.actions.assertCanEnqueue({ type: "panel.update" })).not.toThrow();

    expect((await program(`/sandboxes/${id}`, "DELETE")).status).toBe(202);
    expect((await program(`${web}/restart`, "POST")).status).toBe(404);
    await until(
      () => read(id),
      ({ state }) => state === "ended",
    );
    const statuses = south.db.select().from(actions).all();
    const statusOf = (one: string) => statuses.find((row) => row.id === one)?.status;
    expect([statusOf(work.id), statusOf(restart.body.id)]).toEqual(["cancelled", "cancelled"]);
    expect(tracesLeft(south)).toEqual({ lines: [MODEL], cursors: [MODEL], restores: [MODEL] });
  });

  // That call is made whatever the two versions are: a panel can be put back to one that knows no sandbox.
  it("goes the way every project does for a panel that doesn't say what it is", () => {
    const asked = { project: COPY, since: 0, deleteVolumes: true };
    expect(expiryRemoval.parse(asked)).toEqual({ ...asked, passing: false });
  });

  it("is judged on the server that would run it: its room, what it reaches, and whether it answers", async () => {
    const { deps } = shop.servers.on("south");
    const reading = { at: deps.now(), memoryPercent: 40, cpuPercent: 5, diskPercent: 85 };
    noteCapacityReading(deps, reading);
    const crowded = await program("/sandboxes", "POST", { model: MODEL, requestKey: "TICKET-1" });
    expect([crowded.status, apiErrorOf(crowded).code]).toEqual([409, "node_capacity_exceeded"]);
    expect(apiErrorOf(crowded).params).toMatchObject({ node: "south" });
    noteCapacityReading(deps, { ...reading, diskPercent: 40 });

    await api("/projects/shop/services/docs/environment", "PUT", {
      env: "DATABASE_URL=mysql://site:hunter2@db.example.com:3306/site",
    });
    const outside = await program("/sandboxes", "POST", { model: MODEL, requestKey: "TICKET-1" });
    expect([outside.status, apiErrorOf(outside)]).toMatchObject([
      409,
      { code: "sandbox_model_unfit", params: { project: MODEL, problem: "outside", service: "docs" } },
    ]);
    await api("/projects/shop/services/docs/environment", "PUT", { env: "TITLE=Help" });

    const back = await shop.lose("south");
    const lost = await program("/sandboxes", "POST", { model: MODEL, requestKey: "TICKET-1" });
    expect(lost.status).toBeGreaterThanOrEqual(500);
    expect(liveSandboxes(dbOf("main"))).toEqual([]);
    expect(findProject(dbOf("main"), COPY)).toBeUndefined();
    back();
  });

  it("can't be made of what is spread over several servers", async () => {
    await shop.makeApp("front", "TITLE=Shop");
    const refused = await program("/sandboxes", "POST", { model: MODEL });
    expect(apiErrorOf(refused)).toMatchObject({
      code: "sandbox_model_unfit",
      params: { problem: "several_servers" },
    });
    // Its limits can still be changed, and the answer says what is wrong with it.
    const changed = await api<SandboxModel>(`/sandboxes/models/${MODEL}`, "PUT", { cpus: 1 });
    expect(changed.body).toMatchObject({ cpus: 1, node: null, problem: "several_servers" });
  });

  it("goes when that server is the one without room, and not when another is", async () => {
    const { id } = await sandboxOnceMade(program, { model: MODEL });
    const { deps } = shop.servers.context;
    const nodeId = (name: string) => findNodeByName(dbOf("main"), name)?.id ?? "";
    const disk = (server: string, usedBytes: number) => ({ server, usedBytes, totalBytes: 100 });

    noteDisks(deps, [disk("main", 99), disk(nodeId("west"), 99), disk(nodeId("south"), 60)]);
    settleSandboxes(deps);
    expect((await read(id)).state).toBe("ready");

    noteDisks(deps, [disk("main", 60), disk(nodeId("west"), 60), disk(nodeId("south"), 97)]);
    settleSandboxes(deps);
    await until(
      () => read(id),
      ({ endedAt }) => endedAt !== null,
    );
    expect(await read(id)).toMatchObject({ state: "failed" });
    expect(findProject(dbOf("main"), COPY)).toBeUndefined();
    expect(findProject(dbOf("main"), MODEL)).toBeDefined();
  });
});
