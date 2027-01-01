import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEVELOPMENT_SCRIPTS, KNOWN_FILES, KNOWN_PACKAGES } from "./dev-servers";
import { CLONE_SCRIPT, DROP_SCRIPT, LOOK_SCRIPT, readCloneResult } from "./repository-copy";
import { gitAlone, hasTools } from "./testing";

/**
 * What a look reads of a project's folder, and how a repository gets there, each script by itself. They run where
 * every project's folder and every key are, and what a look reads was written by the project's agent.
 */

let dir: string;
let site: string;

function git(args: readonly string[], input = ""): string {
  const { status, stdout, stderr } = spawnSync("git", ["-C", site, ...args], {
    env: gitAlone,
    encoding: "utf8",
    input,
  });
  if (status !== 0) {
    throw new Error(`git ${args.join(" ")}: ${stderr}`);
  }
  return stdout.trim();
}

/** Commits these files. Git keeps a long text that repeats itself in a few bytes. */
function commit(files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(site, path)), { recursive: true });
    writeFileSync(join(site, path), text);
  }
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "Files"]);
}

const NEXT = '{"scripts":{"dev":"next dev"},"dependencies":{"next":"16.5.2"}}\n';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "opsifier-look-test-"));
  site = join(dir, "site");
  mkdirSync(site);
  mkdirSync(join(dir, "tmp"));
  git(["init", "-q", "-b", "main"]);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Puts something else in the way of git: `$last` is its last argument, and `git` the real one. */
function standIn(when: string, script: string): void {
  const real = spawnSync("sh", ["-c", "command -v git"], { env: gitAlone, encoding: "utf8" }).stdout.trim();
  const file = join(dir, "bin/git");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `#!/bin/sh\ngit() { ${real} "$@"; }\nfor last; do :; done\ncase " $* " in *" ${when} "*) ${script};; esac\nexec ${real} "$@"\n`,
  );
  chmodSync(file, 0o755);
}
const withStandIn = () => ({
  ...gitAlone,
  PATH: `${join(dir, "bin")}:${gitAlone.PATH}`,
  TMPDIR: join(dir, "tmp"),
});
/** What git says when it is refused the memory it asks for. */
const STARVED =
  'echo "fatal: Out of memory, malloc failed (tried to allocate 3000000000 bytes)" >&2; exit 128';

/** At its end, the most MB that the script or its git held. */
const MEASURED = `
import atexit, resource, sys
def say_most_held():
    held = max(resource.getrusage(who).ru_maxrss for who in (resource.RUSAGE_SELF, resource.RUSAGE_CHILDREN))
    print("\\nheld", held // (1024 * 1024 if sys.platform == "darwin" else 1024))
atexit.register(say_most_held)
`;

interface Looked {
  ok: boolean;
  code?: string;
  packages?: Array<{ directory: string; files: string[] }>;
}

/** Looks at the folder as the panel has it done. One that is not over in time answers nothing. */
function look(): { said: Looked | null; held: number } {
  const { stdout } = spawnSync("python3", ["-c", `${MEASURED}${LOOK_SCRIPT}`], {
    encoding: "utf8",
    timeout: 15_000,
    env: withStandIn(),
    input: JSON.stringify({
      dir: site,
      relay: true,
      token: "",
      scripts: DEVELOPMENT_SCRIPTS,
      known: KNOWN_PACKAGES,
      files: KNOWN_FILES,
    }),
  });
  const [, said] = /^opsifier-studio-look (.*)$/m.exec(stdout) ?? [];
  const [, held] = /^held (\d+)$/m.exec(stdout) ?? [];
  return { said: said === undefined ? null : (JSON.parse(said) as Looked), held: Number(held) };
}

describe.skipIf(!hasTools)("a look at a folder that was there already", () => {
  it("finds its packages, with the files that say what starts them, and leaves nothing behind", () => {
    commit({
      "package.json": "{}",
      "apps/site/package.json": NEXT,
      "apps/site/next.config.ts": "export default {};\n",
      "apps/site/README.md": "\n",
    });

    const { said, held } = look();

    expect(said).toMatchObject({
      ok: true,
      branch: "main",
      packages: [
        { directory: "", files: [], uses: [] },
        { directory: "apps/site", files: ["next.config.ts"], uses: ["next"] },
      ],
    });
    expect(held).toBeLessThan(100);
    expect(readdirSync(join(dir, "tmp"))).toEqual([]);
  }, 30_000);

  it("waits for nothing that its agent put where git looks for objects to borrow", () => {
    commit({ "package.json": NEXT });
    expect(spawnSync("mkfifo", [join(site, ".git/objects/info/alternates")]).status).toBe(0);

    expect(look().said).toMatchObject({ ok: true, packages: [] });
  }, 30_000);

  it("says that it takes too much memory, and never that there is nothing", () => {
    commit({ "package.json": NEXT });
    standIn("ls-tree", STARVED);

    expect(look().said).toEqual({ ok: false, code: "large" });
    expect(readdirSync(join(dir, "tmp"))).toEqual([]);
  }, 30_000);

  it("takes little memory for folders inside folders, which a few KB can hold a great many of", () => {
    commit({ "package.json": NEXT });
    const name = (index: number) => `${"a-long-name-for-a-folder-".repeat(7)}${index}`;
    const ten = (line: string) =>
      Array.from({ length: 10 }, (_, index) => `${line}\t${name(index)}\n`).join("");
    let tree = git(["mktree"], ten(`100644 blob ${git(["hash-object", "-w", "--stdin"])}`));
    // 100,000 files, whose paths are 90 MB.
    for (let depth = 0; depth < 4; depth += 1) {
      tree = git(["mktree"], ten(`040000 tree ${tree}`));
    }
    const root = `040000 tree ${tree}\tfolders\n100644 blob ${git(["rev-parse", "HEAD:package.json"])}\tpackage.json\n`;
    git(["update-ref", "refs/heads/main", git(["commit-tree", git(["mktree"], root), "-m", "Folders"])]);

    const { said, held } = look();

    expect(said).toMatchObject({ ok: true });
    expect(held).toBeLessThan(100);
  }, 60_000);

  it("reads so much of its packages and no more, and passes over what is no package", () => {
    const padded = (size: number) => JSON.stringify({ name: "large", padding: "x".repeat(size) });
    commit({
      "apps/deep/package.json": "[".repeat(400_000),
      "apps/site/package.json": NEXT,
      ...Object.fromEntries(
        Array.from({ length: 30 }, (_, index) => [`packages/p${index + 10}/package.json`, padded(900_000)]),
      ),
    });

    const { said, held } = look();

    const found = said?.packages?.map(({ directory }) => directory) ?? [];
    expect(found[0]).toBe("apps/site");
    // 10 MB of them.
    expect(found).toHaveLength(11);
    expect(held).toBeLessThan(150);
  }, 60_000);
});

describe.skipIf(!hasTools)("a copy of a repository", () => {
  const projects = () => join(dir, "projects");
  const inProjects = () => readdirSync(projects()).sort();

  /** Copies it as the panel has it done. `seconds` is all the time it is given, in place of its minutes. */
  function copy(request: Record<string, unknown> = {}, seconds?: number) {
    const script =
      seconds === undefined ? CLONE_SCRIPT : CLONE_SCRIPT.replace(/alarm\(\d{2,}\)/, `alarm(${seconds})`);
    const { stdout } = spawnSync("python3", ["-c", script], {
      encoding: "utf8",
      timeout: 15_000,
      env: withStandIn(),
      input: JSON.stringify({ dir: join(projects(), "site"), url: site, relay: true, token: "", ...request }),
    });
    return readCloneResult(stdout);
  }

  it("is made beside, and takes its place once it is whole", () => {
    commit({ "package.json": NEXT });
    standIn("clone", `git "$@"; ls -A "$(dirname "$(dirname "$last")")" > ${join(dir, "seen")}; exit 0`);

    expect(copy({ work: "studio/site" })).toMatchObject({ ok: true, reused: false, branch: "studio/site" });

    expect(spawnSync("cat", [join(dir, "seen")], { encoding: "utf8" }).stdout).toMatch(
      /^\.opsifier-copy-\w+\n$/,
    );
    expect(inProjects()).toEqual(["site"]);
    expect(readdirSync(join(projects(), "site")).sort()).toEqual([".git", "package.json"]);
    expect(copy({ work: "studio/site" })).toMatchObject({ ok: true, reused: true, branch: "studio/site" });
  }, 30_000);

  it("leaves nothing once it is given up, whatever git had started", async () => {
    commit({ "package.json": NEXT });
    // What puts a large repository together goes on after the git that started it, and makes its folder again.
    standIn("clone", '(sleep 3; mkdir -p "$last/.git/objects/pack") & sleep 30');

    expect(copy({}, 1)).toEqual({ ok: false, code: "late" });

    expect(inProjects()).toEqual([]);
    await sleep(2_500);
    expect(inProjects()).toEqual([]);
  }, 30_000);

  it.each([
    [STARVED, { ok: false, code: "large" }],
    ["kill -9 $$", { ok: false, code: "large" }],
    [
      "echo 'fatal: the disk is full' >&2; exit 128",
      { ok: false, code: "failed", message: "fatal: the disk is full" },
    ],
    ["exit 1", { ok: false, code: "failed", message: "" }],
  ])("says why git could not, when it ends with %s", (script, why) => {
    commit({ "package.json": NEXT });
    standIn("clone", script);
    expect(copy()).toMatchObject(why);
    expect(inProjects()).toEqual([]);
  });

  // Nothing is closed to root.
  it.skipIf(process.getuid?.() === 0)(
    "says so when the projects folder is not its user's to write in",
    () => {
      commit({ "package.json": NEXT });
      mkdirSync(projects(), { mode: 0o555 });

      expect(copy()).toEqual({
        ok: false,
        code: "folder",
        message: expect.stringContaining("Permission denied"),
      });
      expect(inProjects()).toEqual([]);
    },
  );

  it("clears what a container that stopped left long ago, and nothing else", () => {
    commit({ "package.json": NEXT });
    const long = new Date(Date.now() - 2 * 3_600_000);
    for (const [name, at] of [
      [".opsifier-copy-old", long],
      [".opsifier-copy-new", new Date()],
      [".cache", long],
      ["another", long],
    ] as const) {
      mkdirSync(join(projects(), name, "copy"), { recursive: true });
      utimesSync(join(projects(), name), at, at);
    }

    expect(copy()).toMatchObject({ ok: true });
    expect(inProjects()).toEqual([".cache", ".opsifier-copy-new", "another", "site"]);
  });

  it("takes the place of nothing that somebody made there in the meantime", () => {
    commit({ "package.json": NEXT });
    standIn("clone", `git "$@"; mkdir -p ${join(projects(), "site/theirs")}; exit 0`);

    expect(copy()).toEqual({ ok: false, code: "exists" });
    expect(readdirSync(join(projects(), "site"))).toEqual(["theirs"]);
    expect(inProjects()).toEqual(["site"]);
  });

  it("is taken away when it is asked to be, and only that one", () => {
    mkdirSync(join(projects(), "site/.git"), { recursive: true });
    mkdirSync(join(projects(), "site-2"));
    const drop = () =>
      spawnSync("python3", ["-c", DROP_SCRIPT], {
        encoding: "utf8",
        input: JSON.stringify({ dir: join(projects(), "site") }),
      });

    expect(drop().stdout).toBe("opsifier-ok\n");
    expect(inProjects()).toEqual(["site-2"]);
    expect(drop().status).toBe(1);
    expect(existsSync(join(projects(), "site-2"))).toBe(true);
  });
});
