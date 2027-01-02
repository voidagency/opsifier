import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type FullDiskMoment,
  fullDiskMoments,
  uncaughtDuring,
  writeStreamOnFullDisk,
} from "../../testing/failing-streams";
import { LocalBackend } from "./backends/local";
import { S3Backend } from "./backends/s3";
import type { StorageBackend } from "./backends/types";

const disk = vi.hoisted(() => ({ full: "half-way" as FullDiskMoment }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    createWriteStream: (...args: Parameters<typeof actual.createWriteStream>) =>
      writeStreamOnFullDisk(actual, args, disk.full),
  };
});

const CONTENT = Buffer.alloc(300_000, "x");
let dir: string;
let server: Server;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "opsifier-storage-"));
  mkdirSync(join(dir, "kept"));
  mkdirSync(join(dir, "fetched"));
  writeFileSync(join(dir, "kept", "db.sql.gz"), CONTENT);
  server = createServer((_request, response) => response.end(CONTENT));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

const backends: Record<string, () => StorageBackend> = {
  "a folder of this server": () => new LocalBackend(join(dir, "kept")),
  "an S3 storage": () =>
    new S3Backend({
      kind: "generic-s3",
      accessKeyId: "AKIA",
      secretAccessKey: "secret",
      bucket: "my-bucket",
      region: "us-east-1",
      endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      storageClass: null,
      prefix: "",
    }),
};

describe.each(Object.keys(backends))("a file fetched from %s", (name) => {
  it.each(fullDiskMoments)(
    "says that the disk here is full at its %s, and leaves nothing",
    async (moment) => {
      disk.full = moment;
      const backend = backends[name]?.() as StorageBackend;
      const { uncaught, thrown } = await uncaughtDuring(() =>
        backend.download("db.sql.gz", join(dir, "fetched", "backup")),
      );

      expect(uncaught).toEqual([]);
      expect(thrown).toMatchObject({ kind: "failed", message: "This server's disk ran out of space." });
      expect(readdirSync(join(dir, "fetched"))).toEqual([]);
    },
  );
});
