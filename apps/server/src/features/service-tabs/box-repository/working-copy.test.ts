import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type LocalSetting, localSetting } from "./testing";
import { parseStatus, readFileDiff, readRepositoryStatus } from "./working-copy";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const entries = (...lines: string[]) => lines.map((line) => `${line}\0`).join("");

describe("what git status answers", () => {
  it("is read with the branch, the commit, and every file by its own name", () => {
    const { branch, head, files } = parseStatus(
      entries(
        `# branch.oid ${SHA}`,
        "# branch.head updates/december",
        "# branch.upstream origin/main",
        "# branch.ab +1 -0",
        `1 .M N... 100644 100644 100644 ${SHA} ${SHA} composer.lock`,
        `1 M. N... 100644 100644 100644 ${SHA} ${SHA} with  two spaces.txt`,
        `1 .D N... 100644 100644 000000 ${SHA} ${SHA} gone.txt`,
        `1 A. N... 000000 100644 100644 ${SHA} ${SHA} staged.txt`,
        `1 AD N... 000000 100644 000000 ${SHA} ${SHA} never.txt`,
        `1 .M SCMU 160000 160000 160000 ${SHA} ${SHA} lib`,
        `u UU N... 100644 100644 100644 100644 ${SHA} ${SHA} ${SHA} both.txt`,
        "? new/file.txt",
        "? vendored/",
        "? line\nbreak.txt",
      ),
    );
    expect(branch).toBe("updates/december");
    expect(head).toBe(SHA);
    expect(files.map(({ path, kind, committable }) => [path, kind, committable])).toEqual([
      ["both.txt", "conflicted", false],
      ["composer.lock", "modified", true],
      ["gone.txt", "deleted", true],
      ["lib", "submodule", false],
      ["line break.txt", "added", false],
      ["new/file.txt", "added", true],
      ["staged.txt", "added", true],
      ["vendored", "nested", false],
      ["with  two spaces.txt", "modified", true],
    ]);
  });

  it("is a commit with no branch, or a branch with no commit", () => {
    expect(parseStatus(entries(`# branch.oid ${SHA}`, "# branch.head (detached)"))).toMatchObject({
      branch: null,
      head: SHA,
    });
    expect(parseStatus(entries("# branch.oid (initial)", "# branch.head main"))).toMatchObject({
      branch: "main",
      head: null,
    });
  });

  it("names once a file that is no longer followed and still there", () => {
    const { files } = parseStatus(
      entries(`1 D. N... 100644 000000 000000 ${SHA} ${SHA} settings.php`, "? settings.php"),
    );
    expect(files).toEqual([{ path: "settings.php", kind: "modified", committable: true, untracked: true }]);
  });
});

describe("a repository in a box", () => {
  let here: LocalSetting;

  beforeEach(() => {
    here = localSetting();
    here.workspace.git("init", "--quiet", "--initial-branch=main", ".");
  });

  afterEach(() => {
    here.clean();
  });

  const status = async (linked: string | null = null) => {
    const { workingCopy, problem } = await readRepositoryStatus(here.git, linked);
    expect(problem).toBeNull();
    if (workingCopy === null) {
      throw new Error("There is no working copy.");
    }
    return workingCopy;
  };

  it("is described before its first commit", async () => {
    here.workspace.put("index.php", "<?php\n");
    expect(await status("git.example.com/acme/shop")).toEqual({
      branch: "main",
      head: null,
      follows: null,
      ahead: 0,
      behind: 0,
      operation: null,
      origin: null,
      matchesLink: null,
      changes: [{ path: "index.php", kind: "added", committable: true }],
      changesOmitted: 0,
      commits: [],
      commitsOmitted: 0,
      branches: [{ name: "main", local: true, remote: false }],
      identity: null,
    });
    expect((await readFileDiff(here.git, "index.php")).text).toContain("+<?php");
  });

  it("tells who commits here, and which repository it is, without what its address hides", async () => {
    here.workspace.git("config", "user.name", "Sam Doe");
    here.workspace.git("config", "user.email", "sam@example.com");
    here.workspace.git("remote", "add", "origin", "https://sam:secret@Git.Example.com/acme/Shop.git");
    const copy = await status("git.example.com/acme/shop");
    expect(copy).toMatchObject({
      origin: "git.example.com/acme/shop",
      matchesLink: true,
      identity: { name: "Sam Doe", email: "sam@example.com" },
    });
    expect(JSON.stringify(copy)).not.toContain("secret");
    expect((await status("git.example.com/acme/other")).matchesLink).toBe(false);
  });

  it("lists what waits to be sent, the newest first, and counts the rest", async () => {
    here.workspace.commitAll(Array.from({ length: 53 }, (_, index) => `Change ${index + 1}\n\nA reason.`));
    const { commits, commitsOmitted } = await status();
    expect(commits).toHaveLength(50);
    expect(commits[0]).toMatchObject({ subject: "Change 53", author: "Sam" });
    expect(Number.isNaN(Date.parse(commits[0]?.committedAt ?? ""))).toBe(false);
    expect(commitsOmitted).toBe(3);
  });

  it("says what was started and not finished", async () => {
    here.workspace.commit("One", { "a.txt": "one\n" });
    here.workspace.git("switch", "--quiet", "--create", "other");
    here.workspace.commit("Theirs", { "a.txt": "theirs\n" });
    here.workspace.git("switch", "--quiet", "main");
    here.workspace.commit("Mine", { "a.txt": "mine\n" });
    expect((await status()).operation).toBeNull();

    expect(() => here.workspace.git("merge", "other")).toThrow();
    const merging = await status();
    expect(merging.operation).toBe("merge");
    expect(merging.changes).toEqual([{ path: "a.txt", kind: "conflicted", committable: false }]);
    here.workspace.git("merge", "--abort");

    expect(() => here.workspace.git("rebase", "other")).toThrow();
    expect(await status()).toMatchObject({ operation: "rebase", branch: null });
    here.workspace.git("rebase", "--abort");

    expect(() => here.workspace.git("cherry-pick", "other")).toThrow();
    expect((await status()).operation).toBe("cherry_pick");
  });

  it("is the one of its own folder, never one above it", async () => {
    mkdirSync(here.workspace.at("sites"));
    expect(await readRepositoryStatus(here.git.in("sites"), null)).toMatchObject({
      folder: "sites",
      workingCopy: null,
      problem: { code: "no_repository" },
    });
    expect(await readRepositoryStatus(here.git.in("nowhere"), null)).toMatchObject({
      problem: { code: "no_repository" },
    });
  });

  it("is told apart from one that can't be read", async () => {
    here.workspace.put(".git/config", "[core\nbroken");
    const { workingCopy, problem } = await readRepositoryStatus(here.git, null);
    expect(workingCopy).toBeNull();
    expect(problem).toMatchObject({ code: "failed", detail: expect.stringMatching(/bad config/) });
  });

  describe("the difference in one file", () => {
    beforeEach(() => {
      here.workspace.commit("One", { "a.txt": "one\ntwo\n", "gone.txt": "bye\n", "image.png": "\0png" });
    });

    it("is against the last commit, staged or not", async () => {
      here.workspace.put("a.txt", "one\ntwo, staged\n");
      here.workspace.git("add", "a.txt");
      here.workspace.put("a.txt", "one\ntwo, staged\nthree\n");
      const diff = await readFileDiff(here.git, "a.txt");
      expect(diff).toMatchObject({ path: "a.txt", kind: "modified", binary: false, truncated: false });
      expect(diff.text).toMatch(/^diff --git a\/a\.txt b\/a\.txt\n/);
      expect(diff.text).toContain("-two\n+two, staged\n+three\n");
    });

    it("is the whole file when it is new or gone", async () => {
      here.workspace.put("new file.txt", "hello\n");
      rmSync(here.workspace.at("gone.txt"));
      expect(await readFileDiff(here.git, "new file.txt")).toMatchObject({
        kind: "added",
        text: expect.stringContaining("+hello\n"),
      });
      expect(await readFileDiff(here.git, "gone.txt")).toMatchObject({
        kind: "deleted",
        text: expect.stringContaining("-bye\n"),
      });
    });

    it("has nothing to read for an image", async () => {
      here.workspace.put("image.png", "\0other");
      here.workspace.put("fresh.png", "\0fresh");
      expect((await readFileDiff(here.git, "image.png")).binary).toBe(true);
      expect((await readFileDiff(here.git, "fresh.png")).binary).toBe(true);
    });

    it("does not take a text that talks about binary files for one", async () => {
      here.workspace.put("a.txt", "Binary files a and b differ\n");
      expect((await readFileDiff(here.git, "a.txt")).binary).toBe(false);
    });

    it("is cut at the end of a line when it is too long", async () => {
      here.workspace.put("a.txt", `${"0123456789".repeat(10)}\n`.repeat(5000));
      const { text, truncated } = await readFileDiff(here.git, "a.txt");
      expect(truncated).toBe(true);
      expect(text.length).toBeLessThanOrEqual(256 * 1024);
      expect(text.endsWith("0123456789\n")).toBe(true);
    });

    it("shows where a link points, and never what is there", async () => {
      here.workspace.put("../outside.txt", "not in the repository\n");
      symlinkSync("../outside.txt", here.workspace.at("link"));
      const { text } = await readFileDiff(here.git, "link");
      expect(text).toContain("+../outside.txt");
      expect(text).not.toContain("not in the repository");
    });

    it("is only for a file that Git lists as changed", async () => {
      here.workspace.put(".gitignore", "secret.env\n");
      here.workspace.put("secret.env", "TOKEN=1\n");
      for (const path of ["gone.txt", "secret.env", "nowhere.txt", ".git/config", ":(glob)*", "*.txt"]) {
        await expect(readFileDiff(here.git, path)).rejects.toThrow("has no changes to show");
      }
    });

    it("runs none of the programs the repository names", async () => {
      const marks = here.workspace.at("marks.txt");
      here.workspace.git("config", "diff.external", `sh -c 'echo ran >> "${marks}"'`);
      here.workspace.git("config", "diff.shout.textconv", `sh -c 'echo ran >> "${marks}"'`);
      here.workspace.git("config", "core.fsmonitor", `echo ran >> "${marks}"`);
      here.workspace.put(".gitattributes", "*.txt diff=shout\n");
      here.workspace.put("a.txt", "changed\n");
      expect((await readFileDiff(here.git, "a.txt")).text).toContain("+changed");
      expect((await status()).changes.map(({ path }) => path)).toEqual([".gitattributes", "a.txt"]);
    });
  });
});
