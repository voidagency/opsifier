import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ArchivedEntry, ArchiveFilter, ArchiveTooLargeError } from "./archive-filter";
import { END, entry, notes } from "./archive-testing";

/** What comes out, whichever way the archive comes in. */
async function filtered(
  archive: Buffer,
  wants: (entry: ArchivedEntry) => boolean,
  { maxBytes = Number.POSITIVE_INFINITY, piece = 64 * 1024 } = {},
) {
  const pieces = Array.from({ length: Math.ceil(archive.length / piece) }, (_, index) =>
    archive.subarray(index * piece, (index + 1) * piece),
  );
  const filter = new ArchiveFilter(wants, maxBytes);
  const [out] = await Promise.all([buffer(filter), pipeline(Readable.from(pieces), filter)]);
  return { out, files: filter.files, bytes: filter.bytes };
}

describe("an archive with some of its entries left out", () => {
  it("keeps the others as they were, however it is cut up on the way", async () => {
    const kept = [entry("5", "files/"), entry("0", "files/a.txt", "a".repeat(700)), entry("2", "files/link")];
    const archive = Buffer.concat([
      kept[0] as Buffer,
      entry("0", "files/image.css", "b".repeat(513)),
      ...kept.slice(1),
      entry("0", "files/empty"),
      END,
    ]);
    for (const piece of [1, 100, 512, 700, archive.length]) {
      const { out, files, bytes } = await filtered(
        archive,
        ({ name }) => !["files/image.css", "files/empty"].includes(name),
        { piece },
      );
      expect(out.equals(Buffer.concat([...kept, END]))).toBe(true);
      expect({ files, bytes }).toEqual({ files: 2, bytes: 700 });
    }
  });

  it("knows each of them by its whole name, its date and whether it is a folder", async () => {
    const long = `files/${"very-long-folder/".repeat(12)}photo.jpg`;
    const seen: ArchivedEntry[] = [];
    const archive = Buffer.concat([
      entry("5", "files/", "", { at: 1_700_000_000 }),
      entry("0", "b.txt", "b", { folder: "files/2026" }),
      notes({ path: long, mtime: "1800000000.25" }),
      entry("0", "files/very-long-folder/", "c", { at: 1 }),
      entry("L", "././@LongLink", `${long}.gnu\0`),
      entry("0", "files/very-long-folder/", "d"),
      entry("0", "files/after.txt", "e"),
      END,
    ]);
    await filtered(archive, (found) => {
      seen.push(found);
      return true;
    });
    expect(seen).toEqual([
      { name: "files", isFolder: true, modifiedAt: 1_700_000_000_000 },
      { name: "files/2026/b.txt", isFolder: false, modifiedAt: 0 },
      { name: long, isFolder: false, modifiedAt: 1_800_000_000_250 },
      { name: `${long}.gnu`, isFolder: false, modifiedAt: 0 },
      { name: "files/after.txt", isFolder: false, modifiedAt: 0 },
    ]);
  });

  it("leaves out what was said ahead of an entry along with it", async () => {
    const wanted = Buffer.concat([notes({ path: "files/é/kept" }), entry("0", "files/kept", "kept")]);
    const archive = Buffer.concat([
      notes({ path: "files/dropped" }),
      entry("0", "files/dropped", "dropped"),
      wanted,
      END,
    ]);
    const { out } = await filtered(archive, ({ name }) => name === "files/é/kept");
    expect(out.equals(Buffer.concat([wanted, END]))).toBe(true);
  });

  it("reads a size that is written ahead of the entry, or in bytes", async () => {
    const binary = Buffer.alloc(12);
    binary[0] = 0x80;
    binary.writeUInt32BE(600, 8);
    const last = entry("0", "files/last", "z");
    const archive = Buffer.concat([
      notes({ size: "600" }),
      entry("0", "files/ahead", "a".repeat(600), { size: 0 }),
      entry("0", "files/bytes", "b".repeat(600), { size: binary }),
      // A link says the size of what it leads to, and nothing follows it.
      entry("1", "files/hard", "", { size: 600 }),
      last,
      END,
    ]);
    const { out, files } = await filtered(archive, ({ name }) => name === "files/last");
    expect(out.equals(Buffer.concat([last, END]))).toBe(true);
    expect(files).toBe(1);
  });

  it("stops at the first file there is no room for", async () => {
    const archive = Buffer.concat([
      entry("0", "files/left-out", "x".repeat(5000)),
      entry("0", "files/a", "a".repeat(600)),
      entry("0", "files/b", "b".repeat(600)),
      END,
    ]);
    const wants = ({ name }: ArchivedEntry) => name !== "files/left-out";
    await expect(filtered(archive, wants, { maxBytes: 1200 })).resolves.toMatchObject({ bytes: 1200 });
    await expect(filtered(archive, wants, { maxBytes: 1199 })).rejects.toThrow(ArchiveTooLargeError);
  });

  it("doesn't take an archive that stops short for a whole one", async () => {
    const archive = Buffer.concat([entry("0", "files/a", "a".repeat(600)), entry("0", "files/b", "b"), END]);
    // Between two files as well, where nothing else looks wrong.
    for (const end of [300, 700, 1536, 2048]) {
      await expect(filtered(archive.subarray(0, end), () => true)).rejects.toThrow("before the end");
    }
  });

  it("refuses notes it can't read", async () => {
    const wants = () => true;
    await expect(filtered(Buffer.concat([entry("x", "x", "nonsense"), END]), wants)).rejects.toThrow("notes");
    await expect(
      filtered(Buffer.concat([entry("L", "x", "", { size: 2 ** 30 }), END]), wants),
    ).rejects.toThrow("notes");
  });
});

describe("an archive a real tool made", () => {
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "archive-filter-"));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it("still opens with the same tool, without what was left out", async () => {
    const deep = `files/${"a-folder-with-a-long-name/".repeat(9)}`;
    mkdirSync(join(folder, deep), { recursive: true });
    writeFileSync(join(folder, "files/kept.txt"), "kept");
    writeFileSync(join(folder, "files/dropped.txt"), "dropped");
    writeFileSync(join(folder, deep, "été.txt"), "x".repeat(100_000));
    const archive = execFileSync("tar", ["-C", folder, "--format=pax", "-cf", "-", "files"], {
      maxBuffer: 1 << 24,
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    const { out, files } = await filtered(archive, ({ name }) => name !== "files/dropped.txt");
    const list = execFileSync("tar", ["-tf", "-"], { input: out }).toString();
    expect(files).toBe(2);
    expect(list).toContain("files/kept.txt");
    expect(list).toContain(`${deep}`);
    expect(list).not.toContain("dropped");
  });
});
