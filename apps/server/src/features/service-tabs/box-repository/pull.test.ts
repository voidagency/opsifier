import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cloneRepository } from "./clone";
import { pullLatest } from "./pull";
import { pushBranch } from "./push";
import { type LocalSetting, localSetting, publishSomething } from "./testing";
import { readRepositoryStatus } from "./working-copy";

let here: LocalSetting;

beforeEach(async () => {
  here = localSetting();
  publishSomething(here);
  await cloneRepository(here.exchange(), { branch: null, replace: false });
  here.lines.length = 0;
});

afterEach(() => {
  here.clean();
});

const read = (path: string) => readFileSync(here.workspace.at(path), "utf8");
/** The commit a branch of the shared repository is on. */
const sharedAt = (branch: string) => here.shared.git("rev-parse", `refs/heads/${branch}`);

describe("bringing the latest", () => {
  it("says so when there is nothing new", async () => {
    await pullLatest(here.exchange());
    expect(here.lines.at(-1)).toBe("main is up to date");
  });

  it("moves the branch forward, and learns what became of the others", async () => {
    const { colleague, workspace } = here;
    colleague.git("switch", "--quiet", "--create", "feature/new");
    const feature = colleague.commit("A new branch", { "new.txt": "new\n" });
    colleague.git("switch", "--quiet", "main");
    colleague.commit("One more", { "one.txt": "1\n" });
    const latest = colleague.commit("And another", { "two.txt": "2\n" });
    colleague.git("push", "--quiet", "origin", "main", "feature/new", ":side");

    await pullLatest(here.exchange());

    expect(workspace.git("rev-parse", "HEAD")).toBe(latest);
    expect(read("two.txt")).toBe("2\n");
    expect(workspace.git("rev-parse", "origin/feature/new")).toBe(feature);
    expect(workspace.git("for-each-ref", "--format=%(refname)", "refs/remotes/origin/side")).toBe("");
    expect(workspace.git("status", "--porcelain=v1", "--branch")).toBe("## main...origin/main");
    expect(workspace.git("fsck", "--strict", "--no-dangling")).toBe("");
    expect(here.lines.at(-1)).toBe("main is up to date, with 2 new commits");
    expect(here.lines).toContain("  side is no longer on the repository");
  });

  it("only brings what the box doesn't have", async () => {
    const { colleague } = here;
    // Nothing can make this smaller.
    const noise = Buffer.from(Array.from({ length: 400_000 }, () => Math.floor(Math.random() * 256)));
    colleague.commit("A large file", { "large.bin": noise });
    colleague.git("push", "--quiet", "origin", "main");
    await pullLatest(here.exchange());
    expect(here.lines.find((line) => line.startsWith("Bringing"))).toMatch(/4\d\d\.\d KB/);

    here.lines.length = 0;
    colleague.commit("A small one", { "small.txt": "small\n" });
    colleague.git("push", "--quiet", "origin", "main");
    await pullLatest(here.exchange());
    expect(here.lines.find((line) => line.startsWith("Bringing"))).toMatch(/ \d{1,4} B /);
    expect(read("small.txt")).toBe("small\n");
  });

  it("leaves the branch alone when both sides have commits, and says how to go on", async () => {
    const mine = here.workspace.commit("Mine", { "mine.txt": "mine\n" });
    const theirs = here.colleague.commit("Theirs", { "theirs.txt": "theirs\n" });
    here.colleague.git("push", "--quiet", "origin", "main");

    await expect(pullLatest(here.exchange())).rejects.toThrow(
      /each have commits the other doesn't: 1 here, 1 there.*git merge origin\/main/,
    );
    expect(here.workspace.git("rev-parse", "HEAD")).toBe(mine);
    expect(here.workspace.git("rev-parse", "origin/main")).toBe(theirs);
    // And that does go on.
    here.workspace.git("merge", "--quiet", "--no-edit", "origin/main");
    await pushBranch(here.exchange(), { to: "main", commit: here.workspace.git("rev-parse", "HEAD") });
    expect(sharedAt("main")).toBe(here.workspace.git("rev-parse", "HEAD"));
  });

  it("never writes over a change that is in no commit", async () => {
    here.colleague.commit("Theirs", {
      "README.md": "theirs\n",
      "fresh.txt": "theirs\n",
      "other.txt": "other\n",
    });
    here.colleague.git("push", "--quiet", "origin", "main");
    const before = here.workspace.git("rev-parse", "HEAD");
    here.workspace.put("README.md", "mine\n");
    here.workspace.put("fresh.txt", "mine\n");

    const failure = pullLatest(here.exchange());
    await expect(failure).rejects.toThrow(/would overwrite changes that are in no commit yet/);
    await expect(failure).rejects.toThrow(/README\.md/);
    expect(here.workspace.git("rev-parse", "HEAD")).toBe(before);
    expect(read("README.md")).toBe("mine\n");
    expect(read("fresh.txt")).toBe("mine\n");
    expect(existsSync(here.workspace.at("other.txt"))).toBe(false);
  });

  it("keeps the changes that are in nobody's way", async () => {
    here.colleague.commit("Theirs", { "theirs.txt": "theirs\n" });
    here.colleague.git("push", "--quiet", "origin", "main");
    here.workspace.put("README.md", "mine\n");
    await pullLatest(here.exchange());
    expect(read("README.md")).toBe("mine\n");
    expect(read("theirs.txt")).toBe("theirs\n");
  });

  it("follows a branch that was rewritten, when the box has nothing of its own on it", async () => {
    here.colleague.git("reset", "--quiet", "--hard", "HEAD~1");
    const rewritten = here.colleague.commit("Say it otherwise", {
      "src/index.php": "<?php echo 'bonjour';\n",
    });
    here.colleague.git("push", "--quiet", "--force", "origin", "main");
    // The box's commit is now one that only the box has, so this is for somebody to decide.
    await expect(pullLatest(here.exchange())).rejects.toThrow(/1 here, 1 there/);
    expect(here.workspace.git("rev-parse", "origin/main")).toBe(rewritten);
  });

  it("says that a branch is only here", async () => {
    here.workspace.git("switch", "--quiet", "--create", "mine");
    await pullLatest(here.exchange());
    expect(here.lines.at(-1)).toMatch(/no branch called mine/);
  });

  it("waits for a merge started in the console to be over", async () => {
    here.workspace.commit("Mine", { "README.md": "mine\n" });
    here.colleague.commit("Theirs", { "README.md": "theirs\n" });
    here.colleague.git("push", "--quiet", "origin", "main");
    await expect(pullLatest(here.exchange())).rejects.toThrow(/each have commits/);
    expect(() => here.workspace.git("merge", "origin/main")).toThrow();
    await expect(pullLatest(here.exchange())).rejects.toThrow(/^A merge was started .* not finished/);
  });

  it("refuses a folder that came from another repository, and names both", async () => {
    here.workspace.git("remote", "set-url", "origin", "https://sam:secret@git.example.com/acme/other.git");
    const failure = pullLatest(here.exchange());
    await expect(failure).rejects.toThrow(
      /comes from git\.example\.com\/acme\/other, and this box is linked to/,
    );
    await expect(failure).rejects.not.toThrow(/secret/);
  });

  it("gives a repository without one its origin", async () => {
    here.workspace.git("remote", "remove", "origin");
    await pullLatest(here.exchange());
    expect(here.workspace.git("remote", "get-url", "origin")).toBe(here.url);
    expect(here.lines.at(-1)).toBe("main is up to date");
  });

  it("fills a branch that has no commit yet", async () => {
    here.workspace.git("switch", "--quiet", "--orphan", "side");
    await pullLatest(here.exchange());
    expect(here.workspace.git("rev-parse", "HEAD")).toBe(sharedAt("side"));
    expect(read("side.txt")).toBe("side\n");
  });

  it("asks for a clone when there is nothing to update", async () => {
    await expect(pullLatest(here.exchange({ folder: "elsewhere" }))).rejects.toThrow("Clone it first");
  });
});

describe("what the box says of its repository", () => {
  it("counts what is to send and what is to bring", async () => {
    here.workspace.commit("Mine", { "mine.txt": "mine\n" });
    here.colleague.commit("Theirs", { "theirs.txt": "theirs\n" });
    here.colleague.git("push", "--quiet", "origin", "main");
    await expect(pullLatest(here.exchange())).rejects.toThrow();

    const { workingCopy } = await readRepositoryStatus(here.git, null);
    expect(workingCopy).toMatchObject({
      branch: "main",
      follows: "main",
      ahead: 1,
      behind: 1,
      commitsOmitted: 0,
    });
    expect(workingCopy?.commits.map(({ subject, author }) => [subject, author])).toEqual([["Mine", "Sam"]]);
    expect(workingCopy?.branches).toEqual([
      { name: "main", local: true, remote: true },
      { name: "side", local: false, remote: true },
    ]);
  });
});
