import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ActionEntry,
  deploymentActionTypes,
  type ServerBackupState,
  type ServiceDetail,
} from "@opsifier/contract";
import { eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { openDatabase } from "../../core/db";
import { actions } from "../../core/db/schema";
import type { ComposeContainerInfo, HelperOptions } from "../../core/docker";
import { conflict } from "../../core/errors";
import type { FakeTools, ToolRequest } from "../../core/tools";
import { updateRestore } from "../backups/repo";
import { type FakeEngine, fakeEngine, noteRestore } from "../backups/testing";
import { apiErrorOf, type DatabaseTestContext, PROJECT, setupDatabaseTests } from "../databases/testing";
import { saveApplied } from "../services/repo";
import { BUILT_IN_PROVIDER_ID } from "../storage-providers/service";
import { pendingRestoreFile, restoreStackVolumesDirectory, restoreStackVolumesFile } from "./pending";
import { resumeServerRestore } from "./restore";
import { readServerBackup, startServerBackupSchedule, writeServerBackup } from "./service";

vi.mock("../storage-providers/kept-folder", () => ({ whyNotKept: vi.fn(() => null) }));

const SNAPSHOT = "4f1c0b2a9d8e7f60aabbccddeeff00112233445566778899aabbccddeeff0011";
const SUMMARY = JSON.stringify({ message_type: "summary", snapshot_id: SNAPSHOT, total_bytes_processed: 10 });
const COMPOSE = { "com.docker.compose.project": "shop_stack", "com.docker.compose.volume": "data" };

let suite: DatabaseTestContext;
let engine: FakeEngine;
/** What restic was asked, in the panel's own container. */
let restic: ToolRequest[];
/** What was asked of a container beside the panel, with the settings it was left. */
let beside: Array<{ options: HelperOptions; env: string; mode: number }>;

beforeEach(async () => {
  suite = await setupDatabaseTests();
  Object.assign(suite.context.deps.config, { helperImage: "opsifier:test" });
  engine = fakeEngine(suite.context);
  restic = [];
  beside = [];
  (suite.context.deps.tools as FakeTools).handler = async (request) => {
    if (request.command !== "restic") {
      return undefined;
    }
    restic.push(request);
    if (request.args[0] === "backup") {
      request.onLine?.(SUMMARY);
    }
    return { exitCode: 0, tail: [] };
  };
  suite.context.docker.helperResult = (options) => {
    if (options.command.includes("restic")) {
      const file = options.command[4] ?? "";
      beside.push({ options, env: readFileSync(file, "utf8"), mode: statSync(file).mode & 0o777 });
      return { exitCode: 0, stdout: `${SUMMARY}\n`, stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  await suite.api("/server/backup", "PUT", {
    enabled: true,
    providerId: BUILT_IN_PROVIDER_ID,
    time: "02:30",
    keepDaily: 14,
    keepWeekly: 8,
    keepMonthly: 6,
  });
  restic = [];
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await suite.close();
});

const backUp = () => suite.run("/server/backup/run");
const lastRun = async () => (await suite.api<ServerBackupState>("/server/backup")).body.lastRun;
const addStack = () => suite.api(`/projects/${PROJECT}/compose`, "POST", { name: "stack" });

it("is over in the copy it takes of the panel's state, for the server that is brought back from it", async () => {
  const seen: unknown[] = [];
  const { deps } = suite.context;
  const state = (db: AppDeps["db"]) => ({
    action: db.select().from(actions).where(eq(actions.type, "backup.server")).get()?.status,
    lastRun: readServerBackup({ ...deps, db }).lastRun?.status,
  });
  (deps.tools as FakeTools).handler = async (request) => {
    if (request.command === "restic" && request.args[0] === "backup") {
      const copy = openDatabase(join(deps.config.dataDir, "server-backup/staging/state/opsifier.db"), null);
      seen.push(state(deps.db), state(copy.db));
      copy.close();
      request.onLine?.(SUMMARY);
    }
    return { exitCode: 0, tail: [] };
  };
  expect((await backUp()).status).toBe("succeeded");
  expect(seen).toEqual([
    { action: "running", lastRun: "running" },
    { action: "succeeded", lastRun: "succeeded" },
  ]);
});

describe("the databases of a server backup", () => {
  it("fails when one that runs could not be exported, names it, and keeps the rest", async () => {
    await suite.deployed({ engine: "postgres", databaseName: "app", user: "owner" });
    vi.mocked(suite.context.docker.execAttach).mockRejectedValue(new Error("the container is gone"));

    const action = await backUp();

    expect(action.status).toBe("failed");
    expect(action.error).toMatch(/^Everything was backed up except shop\/db: this database could not/);
    expect(await lastRun()).toMatchObject({ status: "failed", snapshotId: SNAPSHOT, error: action.error });
    expect(restic.map(({ args }) => args[0])).toEqual(["unlock", "backup", "forget"]);
  });

  it("never starts to export one that may not fit on the disk, which would stop the others", async () => {
    await suite.deployed({ engine: "postgres", databaseName: "app", user: "owner" });
    engine.options.sizeBytes = 10 ** 18;

    const action = await backUp();

    expect(engine.dumps).toEqual([]);
    expect(action.error).toMatch(/^Everything was backed up except shop\/db/);
    expect((await suite.api<{ log: string }>(`/actions/${action.id}`)).body.log).toMatch(
      /shop\/db: not exported, Not enough disk space: about 1000000\.0 TB is needed and .+ is free\./,
    );
    expect(restic.map(({ args }) => args[0])).toEqual(["unlock", "backup", "forget"]);
  });

  it("goes on without one that is stopped, and says that none of its data is there", async () => {
    await suite.deployed({ engine: "postgres", databaseName: "app", user: "owner" });
    expect((await suite.run(`${suite.service("db")}/stop`)).status).toBe("succeeded");
    engine.dumps.length = 0;

    expect((await backUp()).status).toBe("succeeded");

    expect(engine.dumps).toEqual([]);
    expect(await lastRun()).toMatchObject({
      status: "succeeded",
      error: "Stopped when it ran, so none of its data is in it: shop/db.",
    });
  });
});

describe("a database that is being restored", () => {
  /** A restore of it as it begins. Answers with what ends it. */
  const restoring = (): (() => void) => {
    const id = noteRestore(suite.context, PROJECT, "db");
    return () => updateRestore(suite.context.deps.db, id, { status: "succeeded" });
  };
  const logOf = async (id: string) => (await suite.api<{ log: string }>(`/actions/${id}`)).body.log;
  /** Starts a backup, up to where it waits for that end. */
  const waitingBackUp = async (): Promise<string> => {
    const { id } = (await suite.api<ActionEntry>("/server/backup/run", "POST")).body;
    await vi.waitFor(async () => expect(await logOf(id)).toContain("waiting for the end of a restore"), 4000);
    return id;
  };

  beforeEach(async () => {
    await suite.deployed({ engine: "postgres", databaseName: "app", user: "owner" });
    engine.dumps.length = 0;
  });

  it("is exported once that is over, since what it holds meanwhile is of no use to anybody", async () => {
    const end = restoring();
    const id = await waitingBackUp();
    expect(engine.dumps).toEqual([]);
    end();

    const action = await suite.waitFor(id);
    expect(action.status).toBe("succeeded");
    expect(engine.dumps).toHaveLength(1);
    expect(action.log.match(/db: waiting for the end of a restore/g)).toHaveLength(1);
  });

  it.each([
    ["was exported", false],
    ["could not be exported for that reason", true],
  ])("is exported again when that began while it %s", async (_, fails) => {
    const exec = vi.mocked(suite.context.docker.execAttach);
    const answer = exec.getMockImplementation() as NonNullable<ReturnType<typeof exec.getMockImplementation>>;
    let begun = false;
    exec.mockImplementation(async (asked) => {
      if (!begun && asked.command.join(" ").includes("pg_dumpall")) {
        begun = true;
        setTimeout(restoring(), 20);
        if (fails) {
          throw new Error("Table definition has changed");
        }
      }
      return answer(asked);
    });

    const action = await backUp();
    expect(action.status).toBe("succeeded");
    expect(engine.dumps).toHaveLength(fails ? 1 : 2);
    expect(await logOf(action.id)).toContain(
      "db: a restore began while it was exported, so it is exported again",
    );
  });

  it("is said to be as that left it when it never got to its end", async () => {
    noteRestore(suite.context, PROJECT, "db", { status: "failed", unresolved: true });
    const action = await backUp();
    expect(action.status).toBe("succeeded");
    expect(await logOf(action.id)).toMatch(
      /shop\/db: .+ exported, as a restore that never got to its end left it\./,
    );
  });

  it("is left out, and named, when that takes too long", async () => {
    restoring();
    const id = await waitingBackUp();
    suite.context.advance(15 * 60_000 + 1);

    const action = await suite.waitFor(id);
    expect(engine.dumps).toEqual([]);
    expect(action.error).toMatch(/^Everything was backed up except shop\/db/);
    expect(action.log).toContain(
      "shop/db: not exported, A restore of db was still under way after 15 minutes.",
    );
  });
});

describe("the images of a registry", () => {
  async function registry(name: string) {
    const created = await suite.api<ServiceDetail>(`/projects/${PROJECT}/registries`, "POST", { name });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const deployment = await suite.waitFor(created.body.activeAction?.id ?? "");
    expect(deployment.status, deployment.log).toBe("succeeded");
  }

  const excluded = () => {
    const args = restic.find((request) => request.args[0] === "backup")?.args ?? [];
    return args.filter((_, index) => args[index - 1] === "--exclude").sort();
  };

  it("are left out, and the log of the backup says so", async () => {
    await registry("images");

    const action = await backUp();

    expect(action.status, action.log).toBe("succeeded");
    expect(excluded()).toEqual([join(suite.context.dataDir, "projects", PROJECT, "images", "volumes")]);
    expect(action.log).toContain("shop/images: its images are left out");
  });

  it("don't come in once it is destroyed, unlike the files of an App that takes its place", async () => {
    await registry("images");
    await suite.run(suite.service("images"), "DELETE", { confirm: "images" });

    await backUp();
    const kept = join(suite.context.dataDir, "projects", PROJECT, "images", "volumes", "data");
    expect(excluded()).toEqual([kept]);

    await suite.api(`/projects/${PROJECT}/services`, "POST", { name: "images" });
    const mount = { type: "volume", name: "data", mountPath: "/srv" };
    expect((await suite.api(`${suite.service("images")}/storage/mounts`, "POST", mount)).status).toBe(201);
    restic = [];
    await backUp();
    expect(excluded()).toEqual([]);
  });
});

describe("the volumes of Compose stacks", () => {
  it("are read by a container that is given them, and whose settings Docker never shows", async () => {
    await addStack();
    await suite.context.docker.createVolume({ name: "shop_stack_data", labels: COMPOSE });
    await suite.context.docker.createVolume({ name: "someone_elses", labels: {} });
    await suite.context.docker.createVolume({
      name: "shop_stack_share",
      labels: { ...COMPOSE, "com.docker.compose.volume": "share" },
      driverOptions: { type: "nfs", o: "addr=10.0.0.9", device: ":/exports" },
    });

    const action = await backUp();

    expect(action.status).toBe("succeeded");
    expect(action.log).toMatch(/shop_stack_share: left out/);
    expect(beside).toHaveLength(1);
    const { options, env, mode } = beside[0] as (typeof beside)[number];
    const { dataDir } = suite.context;
    const staging = join(dataDir, "server-backup", "staging");
    expect(options.binds).toEqual([
      `${dataDir}:${dataDir}`,
      `shop_stack_data:${join(staging, "volumes", "shop_stack_data")}:ro,nocopy`,
    ]);
    expect(options.command.slice(5, 8)).toEqual(["restic", "backup", "--json"]);
    expect(options.command).toContain(staging);
    // The recovery key goes by a file of the panel's, gone as soon as it is read.
    const password = /^RESTIC_PASSWORD='([^']+)'$/m.exec(env)?.[1] ?? "";
    expect(password).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(options)).not.toContain(password);
    expect(mode).toBe(0o600);
    expect(existsSync(options.command[4] ?? "")).toBe(false);
    // Killed when the panel stops, it would leave its lock there, and the next backup could not end.
    expect(options.stopGraceSeconds).toBe(5);
    // Everything else about the repository is asked from the panel.
    expect(restic.map(({ args }) => args[0])).toEqual(["unlock", "forget"]);
    expect(await lastRun()).toMatchObject({ status: "succeeded", snapshotId: SNAPSHOT });
  });

  const container = (child: string, volumes: ComposeContainerInfo["volumes"]): ComposeContainerInfo => ({
    id: child,
    name: `shop_stack-${child}-1`,
    image: "nginx",
    project: "shop_stack",
    child,
    number: 1,
    state: "running",
    status: "Up 3 hours",
    exitCode: null,
    health: null,
    ports: [],
    volumes,
  });

  it("include one that Compose did not make, and say where one without a name is left out", async () => {
    await suite.deployed({ engine: "postgres", databaseName: "app", user: "owner" });
    await addStack();
    const nameless = "c".repeat(64);
    const { docker } = suite.context;
    await docker.createVolume({ name: "shared_media", labels: {} });
    await docker.createVolume({ name: nameless, labels: { "com.docker.volume.anonymous": "" } });
    await docker.createVolume({ name: "someone_elses", labels: {} });
    docker.composeContainers.push(
      container("web", [{ name: "shared_media", target: "/media" }]),
      container("cache", [
        { name: nameless, target: "/data" },
        // Its content is exported, as a copy of a running database's files would be worth nothing.
        { name: "shop_db_data", target: "/db" },
      ]),
    );

    const action = await backUp();

    expect(action.status).toBe("succeeded");
    expect(beside[0]?.options.binds?.slice(1).map((bind) => bind.split(":")[0])).toEqual(["shared_media"]);
    expect(await lastRun()).toMatchObject({
      status: "succeeded",
      error:
        "Not in it, since a volume without a name can't be put back: /data of cache in shop/stack. Name it in the stack's file.",
    });
  });

  it("fail the backup when they can't be read, with what restic said", async () => {
    await addStack();
    await suite.context.docker.createVolume({ name: "shop_stack_data", labels: COMPOSE });
    suite.context.docker.helperResult = () => ({ exitCode: 1, stdout: "", stderr: "Fatal: no space left\n" });

    expect(await backUp()).toMatchObject({
      status: "failed",
      error: "restic backup failed: Fatal: no space left",
    });
  });

  /** A new server just after `install.sh --restore`, with a stack that was running and its volume's files. */
  async function putBack(...others: string[]): Promise<string> {
    const { dataDir } = suite.context;
    const volumes = ["stack", ...others].map((serviceName) => ({
      name: `shop_${serviceName}_data`,
      projectName: PROJECT,
      serviceName,
      labels: { ...COMPOSE, "com.docker.compose.project": `shop_${serviceName}` },
    }));
    for (const { name } of volumes) {
      const files = join(restoreStackVolumesDirectory(dataDir), name);
      mkdirSync(files, { recursive: true });
      writeFileSync(join(files, "kept.txt"), "kept");
    }
    const folder = join(restoreStackVolumesDirectory(dataDir), "shop_stack_data");
    writeFileSync(restoreStackVolumesFile(dataDir), JSON.stringify({ volumes }));
    writeFileSync(
      pendingRestoreFile(dataDir),
      JSON.stringify({ snapshotId: SNAPSHOT, snapshotTime: "2026-11-14T02:30:00Z", hostname: "old-server" }),
    );
    return folder;
  }
  const restore = (): Promise<ActionEntry & { log: string }> => {
    resumeServerRestore(suite.context.deps);
    return suite.waitFor(readServerBackup(suite.context.deps).restore?.actionId as string);
  };

  it("are made again with Compose's own labels and filled before the stack is deployed", async () => {
    await addStack();
    const folder = await putBack();

    expect((await restore()).status).toBe("succeeded");

    expect((await suite.context.docker.inspectVolume("shop_stack_data"))?.labels).toEqual(COMPOSE);
    expect(suite.context.docker.helpers.at(-1)).toMatchObject({
      command: ["cp", "-a", "/from/.", "/to/"],
      binds: [`${folder}:/from:ro`, "shop_stack_data:/to:nocopy"],
    });
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(restoreStackVolumesFile(suite.context.dataDir))).toBe(false);
  });

  it("are left alone when the server has one of that name, and the files stay for a person", async () => {
    await addStack();
    await suite.context.docker.createVolume({ name: "shop_stack_data", labels: COMPOSE });
    const folder = await putBack();

    const action = await restore();

    expect(action.status).toBe("failed");
    expect(action.error).toMatch(/a volume of this name is already on this server, so it was left as it is/);
    expect(suite.context.docker.helpers).toEqual([]);
    expect(existsSync(join(folder, "kept.txt"))).toBe(true);
  });

  it("keep none of the others from coming back, but their stack from starting without its files", async () => {
    const { deps, docker } = suite.context;
    await addStack();
    await suite.api(`/projects/${PROJECT}/compose`, "POST", { name: "other" });
    for (const name of ["stack", "other"]) {
      await suite.api(`${suite.service(name)}/compose/source`, "PUT", {
        type: "inline",
        content: "services:\n  web:\n    image: nginx\n",
      });
      saveApplied(deps.db, PROJECT, name, { sealed: "as it was", answering: null });
    }
    const folder = await putBack("other");
    docker.helperResult = ({ binds }) => {
      if (binds?.includes("shop_stack_data:/to:nocopy")) {
        throw new Error("no space left on device");
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const action = await restore();

    expect(action.error).toContain(
      `shop/stack, volume shop_stack_data: its files could not be put back (no space left on device), so shop/stack was not deployed. They are in ${folder}.`,
    );
    expect(existsSync(join(folder, "kept.txt"))).toBe(true);
    expect(existsSync(join(restoreStackVolumesDirectory(suite.context.dataDir), "shop_other_data"))).toBe(
      false,
    );
    const deployed = deps.db
      .select()
      .from(actions)
      .where(inArray(actions.type, [...deploymentActionTypes]))
      .all();
    expect(new Set(deployed.map(({ serviceName }) => serviceName))).toEqual(new Set(["other"]));
  });

  it("are filled again when the panel stopped halfway through one", async () => {
    await addStack();
    const folder = await putBack();
    await suite.context.docker.createVolume({ name: "shop_stack_data", labels: COMPOSE });
    writeFileSync(`${folder}.begun`, "");

    expect((await restore()).status).toBe("succeeded");
    expect(suite.context.docker.helpers).toHaveLength(1);
  });
});

describe("the snapshot a backup has sent", () => {
  it("is known by its id even when the old ones could not be forgotten", async () => {
    (suite.context.deps.tools as FakeTools).handler = async (request) => {
      if (request.args[0] === "backup") {
        request.onLine?.(SUMMARY);
      }
      return request.args[0] === "forget"
        ? { exitCode: 1, tail: ["Fatal: unable to remove lock"] }
        : { exitCode: 0, tail: [] };
    };

    const action = await backUp();

    expect(action.status).toBe("failed");
    expect(action.error).toMatch(/^The snapshot was sent, but the old ones could not be forgotten: /);
    expect(await lastRun()).toMatchObject({ status: "failed", snapshotId: SNAPSHOT, processedBytes: 10 });
  });

  it("says who is in the way when its repository is locked, and not which command would unlock it", async () => {
    (suite.context.deps.tools as FakeTools).handler = async (request) => {
      if (request.args[0] === "backup") {
        request.onLine?.(SUMMARY);
      }
      return request.args[0] === "forget"
        ? {
            exitCode: 11,
            tail: [
              "unable to create lock in backend: repository is already locked by PID 1 on b0d4a0c102ae by root (UID 0, GID 0)",
              "the `unlock` command can be used to remove stale locks",
            ],
          }
        : { exitCode: 0, tail: [] };
    };

    expect((await backUp()).error).toBe(
      "The snapshot was sent, but the old ones could not be forgotten: restic forget failed: another backup is using this repository, or one was cut short there less than half an hour ago",
    );
  });
});

describe("a server backup under way", () => {
  it("is the only one, whether somebody asks for another or its time comes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let end = () => {};
    (suite.context.deps.tools as FakeTools).handler = (request) =>
      request.args[0] === "backup"
        ? new Promise((resolve) => {
            end = () => {
              request.onLine?.(SUMMARY);
              resolve({ exitCode: 0, tail: [] });
            };
          })
        : Promise.resolve({ exitCode: 0, tail: [] });
    const backups = () =>
      suite.context.deps.db.select().from(actions).where(eq(actions.type, "backup.server")).all();

    const stop = startServerBackupSchedule(suite.context.deps);
    vi.advanceTimersByTime(60_000);
    vi.advanceTimersByTime(5 * 60_000);
    expect(backups()).toHaveLength(1);
    const again = await suite.api("/server/backup/run", "POST");
    expect(again.status).toBe(409);
    expect(apiErrorOf(again).code).toBe("server_backup_running");
    stop();

    await vi.waitFor(() => expect(readServerBackup(suite.context.deps).lastRun?.status).toBe("running"));
    await vi.waitFor(() => {
      end();
      expect(backups()[0]?.status).toBe("succeeded");
    });
    expect(backups()).toHaveLength(1);
  });
});

describe("the daily server backup that can't start", () => {
  it("is tried again a minute later while the panel is about to restart", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { deps } = suite.context;
    const told: ActionRow[] = [];
    deps.actions.onEndedElsewhere((row) => told.push(row));
    let refusal: Error | null = conflict("panel_updating", "The panel is restarting into another version.");
    deps.actions.refuseWith(() => refusal);

    const stop = startServerBackupSchedule(deps);
    vi.advanceTimersByTime(60_000);
    expect(readServerBackup(deps).lastRun).toBeNull();
    refusal = null;
    vi.advanceTimersByTime(60_000);
    stop();

    expect(told).toEqual([]);
    await vi.waitFor(() => expect(readServerBackup(deps).lastRun?.status).toBe("succeeded"));
  });

  it("counts as the day's, is told as failed, and says why", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    // The destination is no longer there.
    writeServerBackup(suite.context.deps, { providerId: "gone" });
    const told: ActionRow[] = [];
    suite.context.deps.actions.onEndedElsewhere((row) => told.push(row));

    const stop = startServerBackupSchedule(suite.context.deps);
    vi.advanceTimersByTime(60_000);
    vi.advanceTimersByTime(5 * 60_000);
    stop();

    expect(told).toEqual([expect.objectContaining({ type: "backup.server", status: "failed" })]);
    expect(readServerBackup(suite.context.deps).lastRun).toMatchObject({
      status: "failed",
      actionId: told[0]?.id,
      error: "Pick a destination for the backup.",
    });
  });
});
