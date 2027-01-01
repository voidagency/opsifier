import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FOLDER_SCRIPT, readFolderReport } from "./folder";
import { PLAIN_FILES, scriptPrelude, WITHIN } from "./git-scripts";

/** What the Studio's scripts read of a folder that its agent writes in, where every other project is too. */

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "opsifier-plain-"));
  mkdirSync(join(root, "site/.git"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const write = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

/** What a script of the test can ask besides: all that `ran` answers, and the most MB that it or its git held. */
const ASIDE = `
import resource
def told(*command, given=b"", most=1000000):
    said, complaint, code = ran(command, given, most)
    return [said.decode(), complaint, code]
def most_held():
    held = max(resource.getrusage(who).ru_maxrss for who in (resource.RUSAGE_SELF, resource.RUSAGE_CHILDREN))
    return held // (1024 * 1024 if sys.platform == "darwin" else 1024)
`;

/** Evaluates this in the scripts' own Python. Anything that waits or never ends is stopped, and answers nothing. */
function ask(expression: string): unknown {
  const script = `import json, os, subprocess, sys\n${PLAIN_FILES}${ASIDE}site = sys.argv[1]\nprint(json.dumps(${expression}))`;
  const { stdout, stderr } = spawnSync("python3", ["-c", script, join(root, "site")], {
    encoding: "utf8",
    timeout: 5_000,
  });
  if (stdout === "") {
    throw new Error(`It answered nothing: ${stderr}`);
  }
  return JSON.parse(stdout);
}

describe.skipIf(spawnSync("python3", ["--version"]).status !== 0)("a folder that an agent writes in", () => {
  it("is read by its plain files only", () => {
    write("site/package.json", "{}");
    write("site/apps/one/package.json", "{ }");
    write("other/secret.json", "not this project's");
    symlinkSync("../other/secret.json", join(root, "site/file.json"));
    symlinkSync("../other", join(root, "site/folder"));
    symlinkSync("/dev/zero", join(root, "site/endless.json"));
    spawnSync("mkfifo", [join(root, "site/pipe.json")]);

    expect(ask('held(site, "package.json")')).toBe("{}");
    expect(ask('held(site, "apps/one/package.json")')).toBe("{ }");
    for (const path of ["absent", "file.json", "folder/secret.json", "endless.json", "pipe.json", "apps"]) {
      expect(ask(`held(site, "${path}")`), path).toBeNull();
    }
    expect(ask('held(site, "a" + chr(0) + "b")')).toBeNull();
    expect(ask('[held(site, "package.json", 2), held(site, "package.json", 1)]')).toEqual(["{}", null]);
  });

  it("has its git settings read, without what they ask to be read with them", () => {
    write("elsewhere", '[remote "origin"]\n\turl = https://git.example.com/team/other.git\n');
    write(
      "site/.git/config",
      `[remote "origin"]\n\turl = https://git.example.com/team/site.git\n[http "https://a=b.example.com"]\n\textraHeader = one\n[include]\n\tpath = ${join(root, "elsewhere")}\n`,
    );

    expect(ask("settings_of(site)")).toEqual([
      ["remote.origin.url", "https://git.example.com/team/site.git"],
      ["http.https://a=b.example.com.extraheader", "one"],
      ["include.path", join(root, "elsewhere")],
    ]);
    expect(ask("origin_of(settings_of(site))")).toBe("https://git.example.com/team/site.git");

    rmSync(join(root, "site/.git"), { recursive: true });
    write("other/.git/config", '[remote "origin"]\n\turl = https://git.example.com/team/other.git\n');
    symlinkSync("../other/.git", join(root, "site/.git"));
    expect(ask("origin_of(settings_of(site))")).toBe("");
  });

  it("says which commit it is on, from the files git keeps that in", () => {
    const [loose, packed, alone] = ["1", "2", "3"].map((digit) => digit.repeat(40));
    write("site/.git/HEAD", "ref: refs/heads/studio/site\n");
    expect(ask("[branch_of(site), commit_of(site)]")).toEqual(["studio/site", null]);

    write(
      "site/.git/packed-refs",
      `# pack-refs with: peeled fully-peeled sorted \n${"4".repeat(40)} refs/heads/other/studio/site\n${packed} refs/heads/studio/site\n`,
    );
    expect(ask("commit_of(site)")).toBe(packed);
    write("site/.git/refs/heads/studio/site", `${loose}\n`);
    expect(ask("commit_of(site)")).toBe(loose);
    write("site/.git/HEAD", `${alone}\n`);
    expect(ask("[branch_of(site), commit_of(site)]")).toEqual(["HEAD", alone]);

    write("outside", `${loose}\n`);
    write("site/outside", `${loose}\n`);
    for (const head of [
      "ref: refs/heads/../../../outside",
      "ref: refs/heads/../../../../outside",
      "ref: refs/heads//a",
      "ref: refs/tags/v1",
      "anything",
    ]) {
      write("site/.git/HEAD", `${head}\n`);
      expect(ask("commit_of(site)"), head).toBeNull();
    }
    for (const head of ["one\ntwo", "one two", `long-${"x".repeat(250)}`]) {
      write("site/.git/HEAD", `ref: refs/heads/${head}\n`);
      expect(ask("[branch_of(site), commit_of(site)]"), head).toEqual(["HEAD", null]);
    }
  });

  it("is read in the time that its size takes, whatever is written there", () => {
    // Both could take a time that goes with the square of their size: an hour, for this much.
    write("site/.git/config", `[remote "x"]\n\turl = ${"a".repeat(990_000)}\n`);
    const { stdout } = spawnSync("python3", ["-c", FOLDER_SCRIPT], {
      encoding: "utf8",
      input: JSON.stringify({ dir: join(root, "site") }),
      timeout: 5_000,
    });
    expect(readFolderReport(stdout)).toMatchObject({ exists: true, credentials: [] });

    const line = "a refs/heads/x\n";
    write("site/.git/HEAD", `ref: refs/heads/x\n${line.repeat(60_000)}y\n`);
    write("site/.git/packed-refs", line.repeat(600_000));
    expect(ask("commit_of(site)")).toBeNull();
  });

  it("takes little memory to read, however little it takes to fill it", () => {
    // 70 KB of settings that git lists in 200 MB, each with the long name of their section.
    write("site/.git/config", `[a "${"x".repeat(20_000)}"]\n${"\tb = 1\n".repeat(10_000)}`);
    expect(ask("[settings_of(site), most_held() < 100]")).toEqual([[], true]);

    const commit = "5".repeat(40);
    write("site/.git/HEAD", "ref: refs/heads/main\n");
    write("site/.git/packed-refs", `${"ab\n".repeat(3_000_000)}${commit} refs/heads/main\n`);
    expect(ask("[commit_of(site), most_held() < 100]")).toEqual([commit, true]);
    write("site/.git/packed-refs", `${"ab\n".repeat(4_000_000)}${commit} refs/heads/main\n`);
    expect(ask("commit_of(site)")).toBeNull();
  });

  it("lends the objects it has itself, and none that it borrows", () => {
    expect(ask("objects_of(site) == os.path.realpath(site) + '/.git/objects'")).toBe(true);

    write("other/.git/objects/pack/one", "not this project's");
    write("site/.git/objects/info/alternates", "../../../other/.git/objects\n");
    expect(ask("objects_of(site)")).toBeNull();
    rmSync(join(root, "site/.git/objects"), { recursive: true });
    symlinkSync("../../other/.git/objects", join(root, "site/.git/objects"));
    expect(ask("objects_of(site)")).toBeNull();
    rmSync(join(root, "site/.git"), { recursive: true });
    symlinkSync("../other/.git", join(root, "site/.git"));
    expect(ask("objects_of(site)")).toBeNull();
  });

  it("is told of by a program up to a size, with how it ended", () => {
    expect(ask('told("cat", given=b"one" * 9)')).toEqual(["one".repeat(9), "", 0]);
    expect(ask('told("sh", "-c", "echo No >&2; exit 3")')).toEqual(["", "No\n", 3]);
    // Stopped for having said enough, which is no failure.
    expect(ask('told("yes", most=5)')).toEqual(["y\ny\ny", "", 0]);
    // It ends before it has read what it is given.
    expect(ask('told("true", given=b"x" * 9000000)')).toEqual(["", "", 0]);
    expect(ask('len(told("sh", "-c", "yes | head -c 9000000 >&2")[1])')).toBe(100_000);
    expect(ask('[starved(*told("sh", "-c", one)[1:]) for one in ("kill -9 $$", "exit 1")]')).toEqual([
      true,
      false,
    ]);
  });

  it("is given up in time, with all that was started to read it", async () => {
    const later = join(root, "later");
    const script = `import json, os, subprocess, sys\n${WITHIN(1, 'sys.exit("late")')}${PLAIN_FILES}ran(["sh", "-c", "(sleep 3; touch ${later}) & sleep 30"])`;
    const { status, stderr } = spawnSync("python3", ["-c", script], { encoding: "utf8", timeout: 10_000 });
    expect([status, stderr]).toEqual([1, "late\n"]);
    await sleep(2_500);
    expect(existsSync(later)).toBe(false);
  }, 15_000);

  it("has one answer, even when tidying up after takes longer than it had", () => {
    const answer = (work: string) =>
      spawnSync("python3", ["-c", `${scriptPrelude("said ", 1)}import time\n${work}`], {
        encoding: "utf8",
        input: JSON.stringify({ relay: true, token: "" }),
        timeout: 10_000,
      }).stdout;
    expect(answer('try:\n    done({"ok": True})\nfinally:\n    time.sleep(2)')).toBe('said {"ok": true}\n');
    expect(answer("time.sleep(5)")).toBe('said {"ok": false, "code": "late"}\n');
  }, 15_000);

  it("gives it before it tidies up, which the panel may not wait for", async () => {
    const read = join(root, "read");
    const script = `${scriptPrelude("said ")}import time
try:
    done({"ok": True})
finally:
    for _ in range(500):
        if os.path.exists("${read}"):
            sys.exit(0)
        time.sleep(0.02)
    sys.exit("Nobody had read it")`;
    const child = spawn("python3", ["-c", script]);
    child.stdout.once("data", () => writeFileSync(read, ""));
    child.stdin.end(JSON.stringify({ relay: true, token: "" }));
    expect(await new Promise((resolve) => child.on("close", resolve))).toBe(0);
  }, 15_000);
});
