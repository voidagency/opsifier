import { link, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestContext, type TestContext } from "../../testing/harness";
import { directorySize, readFolderDisk } from "./disk";

let context: TestContext;
let folder: string;

beforeEach(async () => {
  context = await createTestContext();
  folder = join(context.dataDir, "measured");
  await mkdir(join(folder, "deeper"), { recursive: true });
});

afterEach(async () => {
  await context.close();
});

describe("what a folder takes", () => {
  it("counts a file once, however many names it has", async () => {
    await writeFile(join(folder, "one"), Buffer.alloc(1000));
    await link(join(folder, "one"), join(folder, "deeper", "same"));
    await writeFile(join(folder, "deeper", "other"), Buffer.alloc(200));

    expect(await directorySize(folder)).toBe(1200);
  });

  it("is not looked for any further once nobody waits for it", async () => {
    await writeFile(join(folder, "one"), Buffer.alloc(1000));
    expect(await directorySize(folder, undefined, AbortSignal.abort())).toBe(0);
  });
});

describe("what is left on the disk of a folder", () => {
  it("is asked of the server, which may have a disk there that the panel doesn't see", async () => {
    Object.assign(context.deps.config, { helperImage: "opsifier:test" });
    context.docker.helperResult = ({ command }) => ({
      exitCode: 0,
      stdout: `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sdb1 1000 400 600 40% ${command.at(-1)}\n`,
      stderr: "",
    });
    expect(await readFolderDisk(context.deps, folder)).toEqual({
      usedBytes: 400 * 1024,
      freeBytes: 600 * 1024,
      totalBytes: 1000 * 1024,
    });
    expect(context.docker.helpers.at(-1)?.command.at(-1)).toBe(`/host${folder}`);
  });

  it("is what the panel sees when the server can't be asked", async () => {
    context.docker.helperResult = () => ({ exitCode: 1, stdout: "", stderr: "df: no such file" });
    expect((await readFolderDisk(context.deps, folder))?.freeBytes).toBeGreaterThan(0);
  });
});
