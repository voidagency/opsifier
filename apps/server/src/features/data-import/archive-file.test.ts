import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { realTools } from "../../core/tools";
import { tarArchive, zipArchive } from "../service-tabs/source/build/archive-testing";
import { checkArchive, sendArchive } from "./archive-file";

const hasBsdtar = spawnSync("bsdtar", ["--version"]).error === undefined;
const deps = { tools: realTools };
const LIMITS = { stripTopFolder: false, maxBytes: 1024 ** 3 };

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "opsifier-import-"));
});

afterEach(() => {
  execFileSync("chmod", ["-R", "u+rwX", root]);
  rmSync(root, { recursive: true, force: true });
});

const written = (data: Buffer | string, name = "archive"): string => {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
  return path;
};

/** A real archive of a real folder, which `fill` puts together. */
function packed(format: string, fill: (folder: string) => void): string {
  const folder = join(root, "packed");
  mkdirSync(folder);
  fill(folder);
  const file = join(root, `archive.${format}`);
  execFileSync("bsdtar", ["-a", "-cf", file, "-C", folder, "."], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  return file;
}

const check = (file: string, limits: Partial<typeof LIMITS> = {}) =>
  checkArchive(deps, file, { ...LIMITS, ...limits });

const contentOf = async (file: string, limits: Partial<typeof LIMITS> = {}) =>
  (await check(file, limits)).content;

async function bytesOf(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** What a container would be sent, unpacked by a tar of its own. */
async function sent(file: string, limits: Partial<typeof LIMITS> = {}) {
  let tar: Buffer = Buffer.alloc(0);
  await sendArchive(
    deps,
    await check(file, limits),
    async (stream) => {
      tar = await bytesOf(stream);
    },
    new AbortController().signal,
  );
  const stream = written(tar, "sent.tar");
  const folder = join(root, "sent");
  mkdirSync(folder);
  execFileSync("tar", ["-x", "-o", "-f", stream, "-C", folder]);
  return {
    listing: execFileSync("bsdtar", ["-tvf", stream], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C.UTF-8" },
    })
      .trimEnd()
      .split("\n"),
    read: (name: string) => readFileSync(join(folder, name), "utf8"),
  };
}

describe.skipIf(!hasBsdtar)("looking over an archive", () => {
  it.each(["tar", "tar.gz", "zip", "7z"])("counts what a %s holds", async (format) => {
    const file = packed(format, (folder) => {
      mkdirSync(join(folder, "files/empty"), { recursive: true });
      writeFileSync(join(folder, "files/a.txt"), "hello");
      writeFileSync(join(folder, "files/b.txt"), "x".repeat(2000));
    });
    expect(await contentOf(file)).toEqual({
      files: 2,
      folders: 2,
      links: 0,
      bytes: 2005,
      topFolder: "files",
      convertedName: null,
      closed: 0,
    });
  });

  it("counts what only its owner may read", async () => {
    const file = written(
      tarArchive([
        { name: "open/", type: "5", mode: 0o755 },
        { name: "open/a", mode: 0o644 },
        { name: "open/b", mode: 0o640 },
        { name: "open/again", type: "1", link: "open/b", mode: 0o640 },
        { name: "shut/", type: "5", mode: 0o750 },
        // Its files can be read, but not found.
        { name: "half/", type: "5", mode: 0o754 },
        { name: "latest", type: "2", link: "open/a", mode: 0o700 },
      ]),
    );
    expect((await contentOf(file)).closed).toBe(3);
  });

  it("says when there is no folder around everything", async () => {
    const at = (...names: string[]) => contentOf(written(tarArchive(names.map((name) => ({ name })))));
    expect((await at("a/x", "a/y")).topFolder).toBe("a");
    expect((await at("a/x", "b/y")).topFolder).toBeNull();
    expect((await at("a/x", "readme")).topFolder).toBeNull();
    expect((await at("readme")).topFolder).toBeNull();
  });

  /** bsdtar copies the files that such a list names from the disk it runs on, the panel's here. */
  describe("that is in fact a list of files to fetch", () => {
    const list = () => {
      const secret = written("the panel's own key", "secret.key");
      return `#mtree\n./stolen type=file mode=0644 contents=${secret}\n`;
    };

    it.each<[string, (text: string) => Buffer | string]>([
      ["as it is", (text) => text],
      ["compressed", (text) => gzipSync(text)],
      ["without its first line", (text) => text.slice(text.indexOf("\n") + 1)],
    ])("refuses it: %s", async (_how, wrap) => {
      const file = written(wrap(list()), "site.zip");
      // What makes the refusal matter. If this ever stops holding, so does the reason for the rule.
      const converted = execFileSync("bsdtar", ["-c", "-f", "-", "--format=gnutar", `@${file}`]);
      expect(converted.toString("latin1")).toContain("the panel's own key");
      await expect(check(file)).rejects.toThrow("This is not a zip, tar, 7z or rar archive.");
    });
  });

  it.each<[string, () => Buffer | string, string]>([
    ["text", () => "hello\n", "This is not a zip, tar, 7z or rar archive."],
    [
      "a picture",
      () => Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
      "This is not a zip, tar, 7z or rar archive.",
    ],
    ["nothing in it", () => tarArchive([]), "This archive is empty."],
    ["only what a Mac adds", () => zipArchive([{ name: "__MACOSX/" }]), "This archive is empty."],
    [
      "a password",
      () =>
        zipArchive([
          { name: "open.txt", content: "a" },
          { name: "b.txt", content: "x".repeat(40), locked: true },
        ]),
      "This archive is protected by a password. Make it again without one.",
    ],
    [
      "a name that leaves the folder",
      () => tarArchive([{ name: "../../etc/cron.d/x" }]),
      'entries that would escape its folder, such as "../../etc/cron.d/x"',
    ],
    [
      "a hard link to a file outside",
      () => tarArchive([{ name: "a", type: "1", link: "../../etc/shadow" }]),
      'such as "../../etc/shadow"',
    ],
    [
      "a named pipe",
      () => tarArchive([{ name: "p", type: "6" }]),
      'a special file the panel will not create: "p"',
    ],
    [
      "a file written through its own link",
      () =>
        tarArchive([
          { name: "a/out", type: "2", link: "/etc" },
          { name: "a/out/passwd", content: "x" },
        ]),
      'writes through one of its own links: "a/out/passwd"',
    ],
  ])("refuses one with %s", async (_what, data, message) => {
    await expect(check(written(data()))).rejects.toThrow(message);
  });

  it("refuses one with folders too deep for other tools to reach", async () => {
    const file = packed("tar", (folder) => mkdirSync(join(folder, "d/".repeat(140)), { recursive: true }));
    await expect(check(file)).rejects.toThrow("nested deeper than the panel allows");
  });

  it("refuses one that was cut short, whatever its format", async () => {
    const text = Array.from({ length: 5000 }, (_, line) => `${line} ${Math.sin(line)}`).join("\n");
    for (const format of ["tar.gz", "zip"]) {
      const file = packed(format, (folder) => writeFileSync(join(folder, "a.txt"), text));
      const whole = readFileSync(file);
      const cut = written(whole.subarray(0, whole.length / 2), `cut.${format}`);
      await expect(check(cut), format).rejects.toThrow(/could not be unpacked|not a zip/);
      rmSync(join(root, "packed"), { recursive: true });
    }
  });

  it("refuses a file whose content was damaged", async () => {
    const data = zipArchive([{ name: "a.txt", content: "untouched text" }]);
    data.write("X", data.indexOf("untouched"));
    await expect(check(written(data))).rejects.toThrow("The archive could not be unpacked");
  });

  it("stops at the space there is, for what the files weigh once unpacked", async () => {
    const zeros = "0".repeat(300_000);
    const zip = packed("zip", (folder) => writeFileSync(join(folder, "zeros"), zeros));
    await expect(check(zip, { maxBytes: 200_000 })).rejects.toThrow("more than the free disk space");
    const tar = written(gzipSync(tarArchive([{ name: "zeros", content: zeros }])), "zeros.tar.gz");
    await expect(check(tar, { maxBytes: 200_000 })).rejects.toThrow("more than the free disk space");
    expect((await contentOf(tar, { maxBytes: 300_000 })).bytes).toBe(300_000);
  });
});

describe.skipIf(!hasBsdtar)("sending an archive", () => {
  it("hands over the same files, with names of any length", async () => {
    const long = `${"dossier très long/".repeat(9)}${"é".repeat(90)}.txt`;
    const file = packed("tar.gz", (folder) => {
      mkdirSync(join(folder, dirname(long)), { recursive: true });
      writeFileSync(join(folder, long), "long");
      writeFileSync(join(folder, "block"), "b".repeat(512));
      writeFileSync(join(folder, "nothing"), "");
      linkSync(join(folder, long), join(folder, "same"));
      symlinkSync(`../${"x".repeat(150)}`, join(folder, "far"));
    });
    const { read, listing } = await sent(file);
    expect(read(long)).toBe("long");
    expect(read("same")).toBe("long");
    expect(read("block")).toBe("b".repeat(512));
    expect(read("nothing")).toBe("");
    expect(listing.find((line) => line.startsWith("l"))).toContain(`far -> ../${"x".repeat(150)}`);
  });

  it("leaves out the top folder, for links between files too", async () => {
    const file = packed("tar", (folder) => {
      mkdirSync(join(folder, "site/files"), { recursive: true });
      writeFileSync(join(folder, "site/files/a"), "a");
      linkSync(join(folder, "site/files/a"), join(folder, "site/b"));
      symlinkSync("files/a", join(folder, "site/current"));
    });
    const { read, listing } = await sent(file, { stripTopFolder: true });
    expect([read("files/a"), read("b"), read("current")]).toEqual(["a", "a", "a"]);
    expect(listing.some((line) => line.includes("site"))).toBe(false);
  });

  it.each([
    [["a/x", "b/y"], 'it has "a" and "b" at its top'],
    [["readme"], 'This archive has a file at its top, "readme"'],
    [["a/x", "readme"], 'it has "a" and "readme" at its top'],
  ])("says why there is no top folder to leave out of %j", async (names, message) => {
    const file = written(tarArchive(names.map((name) => ({ name }))));
    await expect(check(file, { stripTopFolder: true })).rejects.toThrow(message);
  });

  it("puts a name from the root of a server under the folder, like any other", async () => {
    const file = written(tarArchive([{ name: "/etc/passwd", content: "mine" }]));
    expect((await sent(file)).read("etc/passwd")).toBe("mine");
  });

  it("leaves out what a Mac adds to a zip, top folder or not", async () => {
    const file = written(
      zipArchive([
        { name: "site/a.txt", content: "a" },
        { name: "__MACOSX/site/._a.txt", content: "noise" },
      ]),
    );
    expect((await sent(file, { stripTopFolder: true })).listing).toHaveLength(1);
  });

  it("reads the accents of a zip made on Windows", async () => {
    // "été à Fès.txt", in the code page a French Windows writes.
    const name = Buffer.from([0x82, 0x74, 0x82, 0x20, 0x85, 0x20, 0x46, 0x8a, 0x73, 0x2e, 0x74, 0x78, 0x74]);
    const file = written(zipArchive([{ name, content: "ok" }]));
    expect((await contentOf(file)).convertedName).toBe("été à Fès.txt");
    expect((await sent(file)).read("été à Fès.txt")).toBe("ok");
  });

  it("refuses a name in another encoding where nothing says which", async () => {
    const tar = tarArchive([{ name: "caf_.txt" }]);
    tar[3] = 0xe9;
    // The sum of the header, with one byte changed.
    const sum = Number.parseInt(tar.toString("latin1", 148, 154), 8) + 0xe9 - "_".charCodeAt(0);
    tar.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
    await expect(check(written(tar))).rejects.toThrow('a name that is not UTF-8 text: "café.txt"');
  });

  it("leaves folders open to their owner, and no file with special rights", async () => {
    const file = packed("tar", (folder) => {
      mkdirSync(join(folder, "default"));
      writeFileSync(join(folder, "default/settings.php"), "<?php");
      chmodSync(join(folder, "default/settings.php"), 0o444);
      writeFileSync(join(folder, "tool"), "");
      chmodSync(join(folder, "tool"), 0o4755);
      chmodSync(join(folder, "default"), 0o555);
    });
    const { listing } = await sent(file);
    const modeOf = (name: string) => listing.find((line) => line.endsWith(` ${name}`))?.slice(0, 10);
    expect(modeOf("default/")).toBe("drwxr-xr-x");
    expect(modeOf("default/settings.php")).toBe("-r--r--r--");
    expect(modeOf("tool")).toBe("-rwxr-xr-x");
  });

  it("fails with what the receiving side said, and stops reading", async () => {
    const file = packed("tar", (folder) => writeFileSync(join(folder, "big"), "0".repeat(5_000_000)));
    const checked = await check(file);
    const { signal } = new AbortController();
    await expect(
      sendArchive(deps, checked, () => Promise.reject(new Error("tar: disk full")), signal),
    ).rejects.toThrow("tar: disk full");
  });

  it("stops when it is told to", async () => {
    const checked = await check(packed("tar", (folder) => writeFileSync(join(folder, "a"), "a")));
    const stop = new AbortController();
    const sending = sendArchive(
      deps,
      checked,
      (_stream, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
          stop.abort(new Error("Cancelled"));
        }),
      stop.signal,
    );
    await expect(sending).rejects.toThrow("Cancelled");
  });
});
