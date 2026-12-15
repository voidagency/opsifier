import { chmodSync, existsSync, readFileSync, rmSync } from "node:fs";
import { commitBoxRepositoryRequest } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitFiles, switchBranch } from "./commit";
import { type LocalSetting, localSetting } from "./testing";

let here: LocalSetting;
let first: string;

beforeEach(() => {
  here = localSetting();
  here.workspace.git("init", "--quiet", "--initial-branch=main", ".");
  first = here.workspace.commit("First", { "a.txt": "a\n", "b.txt": "b\n", "gone.txt": "bye\n" });
});

afterEach(() => {
  here.clean();
});

const commit = (paths: string[], more: { message?: string; branch?: string; head?: string | null } = {}) =>
  commitFiles(
    here.git,
    commitBoxRepositoryRequest.parse({
      paths,
      message: more.message ?? "Update",
      author: { name: "Zoé Doe", email: "zoe@example.com" },
      branch: more.branch ?? "main",
      head: more.head === undefined ? first : more.head,
    }),
    (line) => here.lines.push(line),
  );
const git = (...args: string[]) => here.workspace.git(...args);
const left = () =>
  git("status", "--porcelain=v1")
    .split("\n")
    .map((line) => line.trim());

describe("committing chosen files", () => {
  it("takes those, changed, new and gone, and leaves the others as they are", async () => {
    here.workspace.put("a.txt", "a, changed\n");
    here.workspace.put("b.txt", "b, changed\n");
    here.workspace.put("new/one.txt", "1\n");
    here.workspace.put("new/two.txt", "2\n");
    rmSync(here.workspace.at("gone.txt"));
    git("add", "b.txt");

    await commit(["a.txt", "gone.txt", "new/one.txt"], {
      message: "Change three files\r\n\r\nFor a reason.",
    });

    expect(git("show", "--no-renames", "--name-status", "--format=%an <%ae>|%cn <%ce>|%B", "HEAD")).toBe(
      "Zoé Doe <zoe@example.com>|Zoé Doe <zoe@example.com>|Change three files\n\nFor a reason.\n\n\nM\ta.txt\nD\tgone.txt\nA\tnew/one.txt",
    );
    expect(git("rev-parse", "HEAD~1")).toBe(first);
    expect(left()).toEqual(["M  b.txt", "?? new/two.txt"]);
    expect(here.lines).toEqual([
      `Committed ${git("rev-parse", "HEAD").slice(0, 10)} on main: Change three files`,
      "  M a.txt",
      "  D gone.txt",
      "  A new/one.txt",
    ]);
  });

  it("takes names that mean something to Git or to a shell for what they are", async () => {
    const names = ["-a.txt", ":(top)b.txt", "*.txt", 'with "quotes".txt', "été 2026.txt", "$(id).txt"];
    for (const name of names) {
      here.workspace.put(name, "x\n");
    }
    here.workspace.put("b.txt", "b, changed\n");
    await commit(names);
    expect(git("show", "-z", "--name-only", "--format=", "HEAD").split("\0").filter(Boolean).sort()).toEqual(
      [...names].sort(),
    );
    expect(left()).toEqual(["M b.txt"]);
  });

  it("makes the first commit of a repository", async () => {
    git("switch", "--quiet", "--orphan", "fresh");
    here.workspace.put("start.txt", "start\n");
    await commit(["start.txt"], { branch: "fresh", head: null });
    expect(git("log", "--format=%s", "fresh")).toBe("Update");
  });

  it("follows a file again that was taken out and is still there", async () => {
    git("rm", "--quiet", "--cached", "a.txt");
    here.workspace.put("a.txt", "a, changed\n");
    await commit(["a.txt"]);
    expect(git("show", "HEAD:a.txt")).toBe("a, changed");
    expect(left()).toEqual([""]);
  });

  it("commits nothing when the branch moved, or is another one", async () => {
    here.workspace.put("a.txt", "a, changed\n");
    git("commit", "--quiet", "--allow-empty", "--message", "Somebody else");
    const now = git("rev-parse", "HEAD");
    await expect(commit(["a.txt"])).rejects.toThrow("not where it was when these files were chosen");
    git("switch", "--quiet", "--create", "other");
    await expect(commit(["a.txt"], { head: now })).rejects.toThrow("not where it was");
    expect(git("rev-parse", "HEAD")).toBe(now);
  });

  it("commits nothing when a file has no changes any more, and names it", async () => {
    here.workspace.put("a.txt", "a, changed\n");
    await expect(commit(["a.txt", "b.txt"])).rejects.toThrow("b.txt has no changes any more");
    expect(git("rev-parse", "HEAD")).toBe(first);
  });

  it("leaves a conflict, and a commit with no branch, to the console", async () => {
    git("switch", "--quiet", "--create", "other");
    here.workspace.commit("Theirs", { "a.txt": "theirs\n" });
    git("switch", "--quiet", "main");
    const mine = here.workspace.commit("Mine", { "a.txt": "mine\n" });
    expect(() => git("merge", "other")).toThrow();
    await expect(commit(["a.txt"], { head: mine })).rejects.toThrow(/^A merge was started/);
    git("merge", "--abort");
    git("switch", "--quiet", "--detach");
    here.workspace.put("b.txt", "b, changed\n");
    await expect(commit(["b.txt"], { head: mine })).rejects.toThrow("No branch is checked out");
  });

  it("puts new files back as they were when Git can't make the commit", async () => {
    here.workspace.put("new.txt", "new\n");
    here.workspace.put(".git/HEAD.lock", "");
    await expect(commit(["new.txt"])).rejects.toThrow(
      /^Nothing was committed: another Git command is at work.*HEAD\.lock behind/,
    );
    expect(left()).toEqual(["?? new.txt"]);
    expect(git("rev-parse", "HEAD")).toBe(first);
  });

  it("runs none of the repository's hooks, and asks for no signature", async () => {
    const marks = here.workspace.at(".git", "marks.txt");
    for (const hook of ["pre-commit", "commit-msg", "post-commit", "prepare-commit-msg"]) {
      here.workspace.put(`.git/hooks/${hook}`, `#!/bin/sh\necho ${hook} >> '${marks}'\nexit 1\n`);
      chmodSync(here.workspace.at(".git", "hooks", hook), 0o755);
    }
    git("config", "commit.gpgSign", "true");
    git("config", "gpg.program", "false");
    here.workspace.put("a.txt", "a, changed\n");
    await commit(["a.txt"]);
    expect(git("log", "-1", "--format=%s")).toBe("Update");
    expect(existsSync(marks)).toBe(false);
  });
});

describe("changing branch", () => {
  const switchTo = (name: string, create = false) =>
    switchBranch(here.git, { name, create }, (line) => here.lines.push(line));

  it("makes one from where the box is, and takes the changes along", async () => {
    here.workspace.put("a.txt", "a, changed\n");
    await switchTo("updates/december", true);
    expect(git("branch", "--show-current")).toBe("updates/december");
    expect(git("rev-parse", "HEAD")).toBe(first);
    expect(left()).toEqual(["M a.txt"]);
    expect(here.lines).toEqual(["Created the branch updates/december and switched to it"]);
  });

  it("goes to one that is here, or that only the repository has, which it then follows", async () => {
    git("branch", "here");
    git("remote", "add", "origin", here.url);
    git("update-ref", "refs/remotes/origin/there", first);
    await switchTo("here");
    expect(git("branch", "--show-current")).toBe("here");
    await switchTo("there");
    expect(git("rev-parse", "--abbrev-ref", "there@{upstream}")).toBe("origin/there");
  });

  it("says why it can't", async () => {
    git("branch", "other");
    await expect(switchTo("nope")).rejects.toThrow("no branch called nope");
    await expect(switchTo("other", true)).rejects.toThrow("already a branch called other");
    await expect(switchTo("main")).rejects.toThrow("main is the branch that is checked out already");
  });

  it("stays where it is rather than losing a change", async () => {
    git("switch", "--quiet", "--create", "other");
    here.workspace.commit("Theirs", { "a.txt": "theirs\n" });
    git("switch", "--quiet", "main");
    here.workspace.put("a.txt", "mine\n");
    await expect(switchTo("other")).rejects.toThrow(
      "Switching to other would overwrite changes that are in no commit yet: a.txt.",
    );
    expect(git("branch", "--show-current")).toBe("main");
    expect(readFileSync(here.workspace.at("a.txt"), "utf8")).toBe("mine\n");
  });
});
