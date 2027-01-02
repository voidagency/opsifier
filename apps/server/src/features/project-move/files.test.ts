import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppDeps } from "../../core/context";
import {
  type FullDiskMoment,
  fullDiskMoments,
  uncaughtDuring,
  writeStreamOnFullDisk,
} from "../../testing/failing-streams";
import { writeFile } from "./target";

const disk = vi.hoisted(() => ({ full: null as FullDiskMoment | null }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    createWriteStream: (...args: Parameters<typeof actual.createWriteStream>) =>
      disk.full === null ? actual.createWriteStream(...args) : writeStreamOnFullDisk(actual, args, disk.full),
  };
});

let dataDir: string;

beforeEach(() => {
  disk.full = null;
  dataDir = mkdtempSync(join(tmpdir(), "opsifier-move-"));
});

afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

const receive = () =>
  writeFile(
    { config: { dataDir } } as AppDeps,
    { move: "m1", project: "shop", service: "db", kind: "export", name: "" },
    Readable.from([gzipSync(Buffer.alloc(300_000, "INSERT INTO items;\n"))]),
    { signal: new AbortController().signal },
  );

describe("what arrives from another server", () => {
  it("is there once it is whole", async () => {
    expect(await receive()).toEqual({ entries: 1, bytes: 300_000 });
    expect(readdirSync(join(dataDir, "moves", "m1"))).toEqual(["db.export"]);
  });

  it.each(fullDiskMoments)("leaves nothing on a disk that is full at its %s", async (moment) => {
    disk.full = moment;
    const { uncaught, thrown } = await uncaughtDuring(receive);

    expect(uncaught).toEqual([]);
    expect(thrown).toMatchObject({ code: "ENOSPC" });
    expect(existsSync(join(dataDir, "moves", "m1"))).toBe(true);
    expect(readdirSync(join(dataDir, "moves", "m1"))).toEqual([]);
  });
});
