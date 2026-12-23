import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ActionEntry, ActionPage, PanelUpdateStatus } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { panelServiceSpec } from "../../bootstrap/specs";
import type { FakeDriver } from "../../core/docker";
import { apiErrorOf, call, setupAdmin, signInMember, type TestContext } from "../../testing/harness";
import {
  as,
  joinNode,
  nodeOf,
  type SimulatedSsh,
  startPanel,
  type TestEngine,
  until,
} from "../../testing/nodes";
import { readJournal, SNAPSHOT_DATABASE, snapshotDir, writeJournal } from "../panel-update/journal";
import { nodeUpdates } from "./updates";

const BEFORE = "1.0.0";
const NOW = "1.1.0";
const imageOf = (version: string) => `ghcr.io/example/opsifier:${version}`;

let context: TestContext;
let ssh: SimulatedSsh;
let admin: string;
const engines: TestEngine[] = [];
const folders: string[] = [];

afterEach(async () => {
  await context.close();
  await Promise.all(engines.splice(0).map((engine) => engine.close()));
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

/** Runs as a Swarm service, the way the installer leaves a panel or an engine. */
const installed = (version: string) => async (server: TestContext) => {
  const docker = server.docker as FakeDriver;
  const network = await docker.inspectNetwork("opsifier");
  await docker.createService(
    panelServiceSpec({
      dataDir: server.dataDir,
      image: imageOf(version),
      networkId: network?.id ?? "n",
      trustedProxies: ["10.0.0.0/24"],
    }),
  );
  docker.advance(8);
};

const at = (version: string, dataDir?: string) => ({
  env: {
    OPSIFIER_VERSION: version,
    OPSIFIER_UPDATE_VERIFY_SECONDS: "0",
    OPSIFIER_RELEASES_URL: "off",
    ...(dataDir === undefined ? {} : { OPSIFIER_DATA_DIR: dataDir }),
  },
});

async function panelAt(version: string): Promise<void> {
  ({ context, ssh } = await startPanel(at(version)));
  admin = await setupAdmin(context.app);
  await installed(version)(context);
}

/** A server that joined when it was at this version, with a folder its next version finds again. */
async function addNodeAt(name: string, version: string, address: string, prepare = installed(version)) {
  const dataDir = mkdtempSync(join(tmpdir(), "opsifier-node-"));
  folders.push(dataDir);
  const engine = await joinNode({ context, ssh }, admin, name, address, { ...at(version, dataDir), prepare });
  engines.push(engine);
  return { engine, dataDir };
}

const update = async (name: string) => (await nodeOf(context, admin, name)).details?.update ?? null;
const becomes = (name: string, state: string | null) =>
  until(
    () => update(name),
    (now) => (now?.state ?? null) === state,
  );
const actionsOf = async (name: string) =>
  (await call<ActionPage>(context.app, `/api/v1/actions?node=${name}`, as(admin))).body.items.filter(
    ({ type }) => type === "panel.update",
  );
const ask = (name: string, cookie = admin) =>
  call<ActionEntry>(context.app, `/api/v1/nodes/${name}/update`, { ...as(cookie), method: "POST" });
/** Swarm was told to replace it: from here on, only another process can say how that went. */
const handedOver = (dataDir: string) =>
  until(
    () => readJournal({ dataDir }),
    (journal) => journal?.state === "applying",
  );
const runs = async (engine: TestEngine) =>
  (await engine.context.docker.inspectService("opsifier"))?.spec.TaskTemplate.ContainerSpec.Image;

describe("a node of an earlier version", () => {
  beforeEach(() => panelAt(NOW));

  it("goes to the version of its panel by itself, in an Action of its own", async () => {
    const { engine, dataDir } = await addNodeAt("edge", BEFORE, "203.0.113.7");
    await handedOver(dataDir);
    await until(
      () => runs(engine),
      (image) => image?.startsWith(`${imageOf(NOW)}@sha256:`) === true,
    );
    const [action] = await actionsOf("edge");
    expect(action).toMatchObject({ status: "running", node: "edge", actorEmail: null });
    expect(await becomes("edge", "running")).toEqual({
      state: "running",
      version: NOW,
      actionId: action?.id,
      error: null,
    });

    await engine.become(at(NOW, dataDir));

    await becomes("edge", null);
    expect(await nodeOf(context, admin, "edge")).toMatchObject({ version: NOW, current: true });
    await until(
      () => actionsOf("edge"),
      (list) => list.length === 1 && list[0]?.status === "succeeded",
    );
  });

  it("waits for the one before it to be done", async () => {
    const first = await addNodeAt("alpha", BEFORE, "203.0.113.7");
    await handedOver(first.dataDir);
    const second = await addNodeAt("beta", BEFORE, "203.0.113.8");
    nodeUpdates(context.deps).look();
    expect(await update("beta")).toMatchObject({ state: "pending", actionId: null });
    expect(await actionsOf("beta")).toEqual([]);

    await first.engine.become(at(NOW, first.dataDir));

    await handedOver(second.dataDir);
    await second.engine.become(at(NOW, second.dataDir));
    await becomes("beta", null);
  });

  it("does not wait for one that is out of reach", async () => {
    const first = await addNodeAt("alpha", BEFORE, "203.0.113.7", async (server) => {
      await installed(BEFORE)(server);
      busy(server);
    });
    expect(apiErrorOf(await ask("alpha")).code).toBe("node_busy");
    ssh.servers.delete("203.0.113.7");
    ssh.cut("203.0.113.7");
    await until(
      () => nodeOf(context, admin, "alpha"),
      ({ status }) => status === "unreachable",
    );
    const second = await addNodeAt("beta", BEFORE, "203.0.113.8");
    await handedOver(second.dataDir);
    expect(await update("alpha")).toMatchObject({ state: "pending" });
    expect(readJournal({ dataDir: first.dataDir })).toBeNull();
  });

  it("stays on the version it went back to until a person tries again", async () => {
    const { engine, dataDir } = await addNodeAt("edge", BEFORE, "203.0.113.7");
    await handedOver(dataDir);
    // The new version did not start, so Swarm brought back the one before.
    await engine.become({ ...at(BEFORE, dataDir), prepare: installed(BEFORE) });

    const failed = await becomes("edge", "failed");
    expect(failed?.error).toContain(`Swarm went back to ${BEFORE}`);
    expect(await nodeOf(context, admin, "edge")).toMatchObject({ version: BEFORE, current: false });
    nodeUpdates(context.deps).look();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(await actionsOf("edge")).toHaveLength(1);

    const again = await ask("edge");
    expect(again.status).toBe(202);
    expect(again.body).toMatchObject({
      type: "panel.update",
      node: "edge",
      actorEmail: "admin@example.com",
    });
    expect(again.body.id).not.toBe(failed?.actionId);
    expect(await update("edge")).toMatchObject({ state: "running", actionId: again.body.id, error: null });
    await until(
      () => readJournal({ dataDir }),
      (journal) => journal?.actionId === again.body.id,
    );
    await engine.become(at(NOW, dataDir));
    await becomes("edge", null);
  });

  it("finishes what it is doing first", async () => {
    let finish = () => {};
    const { dataDir } = await addNodeAt("edge", BEFORE, "203.0.113.7", async (server) => {
      await installed(BEFORE)(server);
      finish = busy(server);
    });
    const refused = await ask("edge");
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused)).toMatchObject({ code: "node_busy", params: { node: "edge" } });
    expect(await update("edge")).toMatchObject({ state: "pending" });
    expect(readJournal({ dataDir })).toBeNull();

    finish();

    await handedOver(dataDir);
  });

  it("says why it could not start", async () => {
    await addNodeAt("edge", BEFORE, "203.0.113.7", async () => {});
    const failed = await becomes("edge", "failed");
    expect(failed).toMatchObject({ actionId: null, error: expect.stringContaining("Swarm service") });
    const refused = await ask("edge");
    expect(refused.status).toBe(503);
    expect(apiErrorOf(refused)).toMatchObject({ code: "node_update_refused", params: { node: "edge" } });
  });

  it("answers with the Action under way when it is asked twice", async () => {
    const { dataDir } = await addNodeAt("edge", BEFORE, "203.0.113.7");
    await handedOver(dataDir);
    const standing = await becomes("edge", "running");
    const again = await ask("edge");
    expect(again.status).toBe(202);
    expect(again.body.id).toBe(standing?.actionId);
    expect(await actionsOf("edge")).toHaveLength(1);
  });

  it("is left alone while the panel itself could still go back", async () => {
    writeJournal(context.runtime.deps.config, {
      ...journalOf(BEFORE, NOW),
      state: "verifying",
      concluded: false,
    });
    const { dataDir } = await addNodeAt("edge", BEFORE, "203.0.113.7");
    nodeUpdates(context.deps).look();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(readJournal({ dataDir })).toBeNull();
    expect(await update("edge")).toMatchObject({ state: "pending" });

    writeJournal(context.runtime.deps.config, journalOf(BEFORE, NOW));
    nodeUpdates(context.deps).look();
    await handedOver(dataDir);
  });

  it("is for an administrator to update", async () => {
    await addNodeAt("edge", BEFORE, "203.0.113.7", async () => {});
    const member = await signInMember(context.app, admin, "member@example.com", []);
    expect((await ask("edge", member)).status).toBe(403);
    expect((await ask("nowhere")).status).toBe(404);
  });
});

describe("a node of the version of its panel, or a later one", () => {
  it("has nothing to do", async () => {
    await panelAt(NOW);
    await addNodeAt("edge", NOW, "203.0.113.7");
    expect(await update("edge")).toBeNull();
    const refused = await ask("edge");
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused).code).toBe("node_current");
  });

  it("goes back to the version it had, and only when a person says so", async () => {
    await panelAt(BEFORE);
    const { dataDir } = await addNodeAt("edge", NOW, "203.0.113.7", async (server) => {
      await installed(NOW)(server);
      (server.docker as FakeDriver).addLocalImage(imageOf(BEFORE));
      const journal = journalOf(BEFORE, NOW);
      const copy = join(snapshotDir(server.runtime.deps.config, journal.snapshotId), SNAPSHOT_DATABASE);
      mkdirSync(dirname(copy), { recursive: true });
      writeFileSync(copy, "");
      writeJournal(server.runtime.deps.config, journal);
    });
    expect(await update("edge")).toEqual({ state: "ahead", version: BEFORE, actionId: null, error: null });
    const refused = await ask("edge");
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused).code).toBe("node_ahead");

    const path = "/api/v1/nodes/edge/system/update";
    const { body } = await call<PanelUpdateStatus>(context.app, path, as(admin));
    expect(body).toMatchObject({ activeVersion: NOW, rollback: { version: BEFORE } });
    // Going forward is only ever its panel's doing.
    const forward = await call(context.app, path, {
      ...as(admin),
      body: { version: "9.0.0", confirm: "update" },
    });
    expect(forward.status).toBe(404);

    const back = await call<ActionEntry>(context.app, `${path}/rollback`, {
      ...as(admin),
      body: { confirm: "rollback" },
    });
    expect(back.status).toBe(202);
    expect(back.body).toMatchObject({ type: "panel.rollback", node: "edge" });
    await until(
      () => readJournal({ dataDir }),
      (journal) => journal?.kind === "rollback" && journal.toVersion === BEFORE,
    );
  });
});

/** Something under way on that server, until the function it returns is called. */
function busy(server: TestContext): () => void {
  let finish = () => {};
  server.deps.actions.enqueue({
    type: "docker.cleanup",
    title: "Clean up Docker",
    run: ({ signal }) =>
      new Promise<void>((resolve) => {
        finish = resolve;
        signal.addEventListener("abort", () => resolve());
      }),
  });
  return () => finish();
}

function journalOf(fromVersion: string, toVersion: string) {
  return {
    id: "update-1",
    actionId: null,
    kind: "update" as const,
    state: "succeeded" as const,
    fromVersion,
    fromImage: imageOf(fromVersion),
    toVersion,
    toImage: imageOf(toVersion),
    digest: null,
    sizeBytes: null,
    snapshotId: "before",
    migrationsAtSnapshot: 0,
    restoreData: false,
    startedAt: "2026-12-01T00:00:00.000Z",
    finishedAt: "2026-12-01T00:01:00.000Z",
    error: null,
    concluded: true,
  };
}
