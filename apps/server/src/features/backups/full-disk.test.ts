import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { BackupConfigEntry, BackupEntry, BackupsDocument } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type FullDiskMoment,
  fullDiskMoments,
  uncaughtDuring,
  writeStreamOnFullDisk,
} from "../../testing/failing-streams";
import { type DatabaseTestContext, PROJECT, setupDatabaseTests } from "../databases/testing";
import { BUILT_IN_PROVIDER_ID } from "../storage-providers/service";
import { dumpStream } from "./restore";
import { exportInstanceToFile } from "./run";
import { type FakeEngine, fakeEngine } from "./testing";

const disk = vi.hoisted(() => ({ full: null as FullDiskMoment | null, folder: "backup-" }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    createWriteStream: (...args: Parameters<typeof actual.createWriteStream>) => {
      return disk.full !== null && String(args[0]).includes(disk.folder)
        ? writeStreamOnFullDisk(actual, args, disk.full)
        : actual.createWriteStream(...args);
    },
  };
});

/** Whether the disk is full before anything is written: not even a folder can be made on it. */
const folders = vi.hoisted(() => ({ refused: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdtemp: async (...args: Parameters<typeof actual.mkdtemp>) => {
      if (folders.refused && String(args[0]).endsWith("backup-")) {
        throw Object.assign(new Error(`ENOSPC: no space left on device, mkdtemp '${args[0]}'`), {
          code: "ENOSPC",
        });
      }
      return actual.mkdtemp(...args);
    },
  };
});

let suite: DatabaseTestContext;
let engine: FakeEngine;
const backupsPath = `/projects/${PROJECT}/services/db/backups`;

async function config(overrides: Record<string, unknown> = {}): Promise<BackupConfigEntry> {
  return (
    await suite.api<BackupConfigEntry>(`${backupsPath}/configs`, "POST", {
      kind: "database",
      enabled: true,
      schedule: "0 2 * * *",
      retention: null,
      databaseName: "app",
      storageProviderId: BUILT_IN_PROVIDER_ID,
      path: "shop/db",
      ...overrides,
    })
  ).body;
}

const latest = async () => (await suite.api<BackupsDocument>(backupsPath)).body.backups[0] as BackupEntry;
const tmpEntries = () => {
  const directory = join(suite.context.dataDir, "tmp");
  return existsSync(directory) ? readdirSync(directory) : [];
};

beforeEach(async () => {
  disk.full = null;
  disk.folder = "backup-";
  folders.refused = false;
  suite = await setupDatabaseTests();
  await suite.deployed({ engine: "postgres", databaseName: "app" });
  // More than the panel holds on to at once, so that the database has to wait for the disk.
  engine = fakeEngine(suite.context, { dump: Buffer.alloc(2 * 1024 * 1024, "INSERT INTO items;\n") });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await suite.close();
});

describe("a disk that is full before anything begins", () => {
  it("ends a backup, whose record says why and is not left under way", async () => {
    const backup = await config();
    folders.refused = true;
    const action = await suite.run(`${backupsPath}/configs/${backup.id}/run`, "POST", {});

    expect(action).toMatchObject({ status: "failed", error: "The disk ran out of space." });
    expect(await latest()).toMatchObject({ status: "failed", error: "The disk ran out of space." });
  });

  it("ends a restore the same way", async () => {
    const backup = await config();
    expect((await suite.run(`${backupsPath}/configs/${backup.id}/run`, "POST", {})).status).toBe("succeeded");
    const { id } = await latest();
    folders.refused = true;
    const action = await suite.run(`${backupsPath}/${id}/restore`, "POST", { confirm: "app" });

    expect(action).toMatchObject({ status: "failed", error: "The disk ran out of space." });
    expect((await suite.api<BackupsDocument>(backupsPath)).body.restores[0]).toMatchObject({
      status: "failed",
      error: "The disk ran out of space.",
    });
  });
});

describe("a backup that cannot be completed", () => {
  it.each(fullDiskMoments)(
    "reports a disk that is full at the %s of its file, with no false success and nothing left behind",
    async (moment) => {
      const backup = await config();
      disk.full = moment;
      engine.options.endlessDump = moment !== "closing";
      let action: Awaited<ReturnType<typeof suite.run>> | undefined;
      const { uncaught } = await uncaughtDuring(async () => {
        action = await suite.run(`${backupsPath}/configs/${backup.id}/run`, "POST", {});
      });

      expect(uncaught).toEqual([]);
      expect(action?.status).toBe("failed");
      expect(action?.error).toMatch(/ran out of space/);
      expect(engine.terminated).toBe(moment === "closing" ? 0 : 1);
      expect(await latest()).toMatchObject({ status: "failed", restorable: false });
      expect(tmpEntries()).toEqual([]);
      expect(existsSync(join(suite.context.dataDir, "backups", "shop"))).toBe(false);
    },
  );

  it.each(fullDiskMoments)(
    "leaves no piece of an export that met a disk full at its %s, and ends the dump",
    async (moment) => {
      const folder = join(suite.context.dataDir, "exports");
      mkdirSync(folder);
      const target = { projectName: PROJECT, serviceName: "db" };
      disk.full = moment;
      disk.folder = "exports";
      engine.options.endlessDump = moment !== "closing";
      const { deps } = suite.context;
      const { uncaught, thrown } = await uncaughtDuring(() =>
        exportInstanceToFile(deps, target, folder, {
          id: "export",
          signal: new AbortController().signal,
          log: () => {},
          phase: () => {},
        } as never),
      );

      expect(uncaught).toEqual([]);
      expect((thrown as Error).message).toBe("The disk ran out of space.");
      expect(readdirSync(folder)).toEqual([]);
      expect(engine.terminated).toBe(moment === "closing" ? 0 : 1);
    },
  );

  it("brings nothing down when the file to read back is gone, whenever that is found out", async () => {
    const unreadable = join(suite.context.dataDir, "not-gzip.sql.gz");
    writeFileSync(unreadable, "not compressed");
    for (const [file, gzipped] of [
      ["/nowhere/dump.sql", false],
      ["/nowhere/dump.sql.gz", true],
      [unreadable, true],
    ] as const) {
      const { uncaught, thrown } = await uncaughtDuring(async () => {
        const dump = dumpStream(file, gzipped);
        await sleep(20);
        for await (const _chunk of dump) {
          // Whoever reads it is told all the same.
        }
      });
      expect(uncaught).toEqual([]);
      expect(thrown).toBeInstanceOf(Error);
    }
  });

  it("reports a destination that stopped accepting writes", async () => {
    const dest = join(suite.context.dataDir, "backups", "readonly");
    mkdirSync(dest, { recursive: true });
    const created = await suite.api<{ id: string }>("/storage-providers", "POST", {
      kind: "local",
      name: "readonly",
      path: dest,
    });
    expect(created.status).toBe(201);
    const target = await config({ storageProviderId: created.body.id, path: "kept" });
    chmodSync(dest, 0o500);
    try {
      const action = await suite.run(`${backupsPath}/configs/${target.id}/run`, "POST", {});
      expect(action.status).toBe("failed");
      expect(action.error).toMatch(/may not write/);
      expect(await latest()).toMatchObject({ status: "failed" });
      expect(tmpEntries()).toEqual([]);
    } finally {
      chmodSync(dest, 0o700);
      rmSync(dest, { recursive: true, force: true });
    }
  });

  it("removes a stored file that disappeared without complaining, when retention looks for it", async () => {
    const target = await config();
    await suite.run(`${backupsPath}/configs/${target.id}/run`, "POST", {});
    const first = await latest();
    rmSync(join(suite.context.dataDir, "backups", first.path), { force: true });

    const removed = await suite.api<{ id: string }>(`${backupsPath}/${first.id}`, "DELETE");
    const action = await suite.waitFor(removed.body.id);
    expect(action.status).toBe("succeeded");
    expect((await latest()).deletedAt).not.toBeNull();
  });
});
