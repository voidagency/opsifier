import { chmodSync, existsSync, readdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cloneRepository } from "./clone";
import { pullLatest } from "./pull";
import { pushBranch } from "./push";
import { type LocalSetting, localSetting, publishSomething } from "./testing";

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

const push = (to: string, commit = here.workspace.git("rev-parse", "HEAD")) =>
  pushBranch(here.exchange(), { to, commit });
/** The commit a branch of the shared repository is on. */
const sharedAt = (branch: string) => here.shared.git("rev-parse", `refs/heads/${branch}`);

describe("sending commits", () => {
  it("sends the branch, writes down what is in it, and knows it is sent", async () => {
    here.workspace.commit("Add a page", { "page.php": "<?php\n", "l'été.php": "<?php\n" });
    const commit = here.workspace.commit("Fix the page", { "page.php": "<?php echo 1;\n" });
    await push("main");

    expect(sharedAt("main")).toBe(commit);
    expect(here.shared.git("fsck", "--strict")).toBe("");
    expect(here.workspace.git("status", "--porcelain=v1", "--branch")).toBe("## main...origin/main");
    const log = here.lines.join("\n");
    expect(log).toMatch(/Sam: Fix the page[\s\S]*page\.php[\s\S]*Sam: Add a page/);
    expect(log).toContain("l'été.php");
    expect(log).not.toMatch(/Say hello/);
    expect(here.lines.at(-1)).toMatch(/^main went from [0-9a-f]{10} to [0-9a-f]{10} on the repository$/);
    expect(readdirSync(`${here.dataDir}/tmp`)).toEqual([]);
  });

  it("makes a branch, without changing which one the box follows", async () => {
    const commit = here.workspace.commit("Update", { "page.php": "<?php\n" });
    const main = sharedAt("main");
    await push("updates/december");
    expect(sharedAt("updates/december")).toBe(commit);
    expect(sharedAt("main")).toBe(main);
    expect(here.workspace.git("rev-parse", "origin/updates/december")).toBe(commit);
    expect(here.workspace.git("rev-parse", "--abbrev-ref", "main@{upstream}")).toBe("origin/main");
  });

  it("never forces anything, whatever the branch is called", async () => {
    here.workspace.commit("Mine", { "mine.txt": "mine\n" });
    const theirs = here.colleague.commit("Theirs", { "theirs.txt": "theirs\n" });
    here.colleague.git("push", "--quiet", "origin", "main");
    await push("+main");
    expect(sharedAt("main")).toBe(theirs);
    expect(sharedAt("+main")).toBe(here.workspace.git("rev-parse", "HEAD"));
  });

  it("makes a branch from commits that are all there already", async () => {
    await push("release");
    expect(sharedAt("release")).toBe(sharedAt("main"));
  });

  it("moves a branch on to commits that are all on another one already", async () => {
    here.workspace.commit("One", { "one.txt": "1\n" });
    const commit = here.workspace.commit("Two", { "two.txt": "2\n" });
    await push("updates/december");
    await push("main");
    expect(sharedAt("main")).toBe(commit);
    expect(here.lines.at(-1)).toMatch(/^main went from [0-9a-f]{10} to [0-9a-f]{10} on the repository$/);
  });

  it("moves a branch on to new commits that follow some it doesn't have either", async () => {
    here.workspace.commit("One", { "one.txt": "1\n" });
    await push("updates/december");
    here.lines.length = 0;
    const commit = here.workspace.commit("Two", { "two.txt": "2\n" });
    await push("main");
    expect(sharedAt("main")).toBe(commit);
    expect(here.shared.git("fsck", "--strict")).toBe("");
    expect(here.lines.join("\n")).toMatch(/Sam: Two/);
    expect(here.lines.join("\n")).not.toMatch(/Sam: One/);
  });

  it("moves a branch on to the merge of it with another", async () => {
    here.workspace.git("switch", "--quiet", "side");
    here.workspace.git("merge", "--quiet", "--no-edit", "origin/main");
    const merge = here.workspace.git("rev-parse", "HEAD");
    await push("side");
    expect(sharedAt("side")).toBe(merge);
    await push("main");
    expect(sharedAt("main")).toBe(merge);
  });

  it("still refuses to lose commits when the box says there is no such risk", async () => {
    here.workspace.commit("One", { "one.txt": "1\n" });
    await push("updates/december");
    const theirs = here.colleague.commit("Theirs", { "theirs.txt": "theirs\n" });
    here.colleague.git("push", "--quiet", "origin", "main");
    // What runs in the box is its owner's business: here, a Git that answers yes to everything asked.
    here.onExec.before = (options) => {
      if (options.command.includes("merge-base")) {
        options.command = ["true"];
      }
    };
    const moved = /main has commits on the repository that this box does not have/;
    await expect(push("main")).rejects.toThrow(moved);
    here.workspace.commit("Two", { "two.txt": "2\n" });
    await expect(push("main")).rejects.toThrow(moved);
    expect(sharedAt("main")).toBe(theirs);
  });

  it("follows a branch made here from its first push on", async () => {
    here.workspace.git("switch", "--quiet", "--create", "mine");
    here.workspace.commit("Mine", { "mine.txt": "mine\n" });
    await push("mine");
    expect(here.workspace.git("rev-parse", "--abbrev-ref", "mine@{upstream}")).toBe("origin/mine");
  });

  it("sends nothing over commits the box doesn't have", async () => {
    here.workspace.commit("Mine", { "mine.txt": "mine\n" });
    const theirs = here.colleague.commit("Theirs", { "theirs.txt": "theirs\n" });
    here.colleague.git("push", "--quiet", "origin", "main");
    await expect(push("main")).rejects.toThrow(
      /main has commits on the repository that this box does not have/,
    );
    expect(sharedAt("main")).toBe(theirs);
  });

  it("is refused by the repository itself when that happens at the last moment", async () => {
    here.workspace.commit("Mine", { "mine.txt": "mine\n" });
    let theirs = "";
    here.onExec.before = ({ command }) => {
      if (command.includes("bundle")) {
        theirs = here.colleague.commit("Theirs", { "theirs.txt": "theirs\n" });
        here.colleague.git("push", "--quiet", "origin", "main");
      }
    };
    await expect(push("main")).rejects.toThrow(
      /main has commits on the repository that this box does not have/,
    );
    expect(sharedAt("main")).toBe(theirs);
  });

  it("passes on what the repository says when it refuses", async () => {
    const hook = here.shared.at("hooks", "pre-receive");
    here.shared.put(
      "hooks/pre-receive",
      "#!/bin/sh\necho 'main is protected: open a pull request.'\nexit 1\n",
    );
    chmodSync(hook, 0o755);
    here.workspace.commit("Mine", { "mine.txt": "mine\n" });
    await expect(push("main")).rejects.toThrow(
      /refused these commits on main: main is protected: open a pull request\..*Nothing was pushed/,
    );
    expect(here.lines).toContain("remote: main is protected: open a pull request.");
  });

  it("sends nothing when the branch moved since it was looked at", async () => {
    const shown = here.workspace.commit("Seen", { "seen.txt": "seen\n" });
    here.workspace.commit("Not seen", { "unseen.txt": "unseen\n" });
    const main = sharedAt("main");
    await expect(push("main", shown)).rejects.toThrow(/not on the commit that was shown any more/);
    expect(sharedAt("main")).toBe(main);
  });

  it("says so when there is nothing to send", async () => {
    await push("main");
    expect(here.lines.at(-1)).toMatch(/^main is already at/);
  });

  it("asks for the latest when it was made on commits the repository let go of", async () => {
    here.colleague.git("reset", "--quiet", "--hard", "HEAD~1");
    here.colleague.git("push", "--quiet", "--force", "origin", "main");
    here.shared.git("reflog", "expire", "--expire=now", "--all");
    here.shared.git("gc", "--quiet", "--prune=now");
    const commit = here.workspace.commit("Mine", { "mine.txt": "mine\n" });
    await expect(push("elsewhere")).rejects.toThrow(/follow others that the repository does not have/);

    await expect(pullLatest(here.exchange())).resolves.toBeUndefined();
    await push("elsewhere");
    expect(sharedAt("elsewhere")).toBe(commit);
  });

  it("never lets the box see what the panel reaches the repository with", async () => {
    here.execs.length = 0;
    here.workspace.commit("Mine", { "mine.txt": "mine\n" });
    const exchange = here.exchange({ remote: { token: "glpat-very-secret-token", username: "oauth2" } });
    await pushBranch(exchange, { to: "main", commit: here.workspace.git("rev-parse", "HEAD") });
    expect(here.execs.length).toBeGreaterThan(5);
    expect(JSON.stringify(here.execs.map(({ command, env }) => [command, env]))).not.toContain("very-secret");
    expect(here.lines.join("\n")).not.toContain("very-secret");
  });

  it("does not run what the repository asks Git to run on the way", async () => {
    const marks = here.workspace.at("marks.txt");
    here.workspace.put("hooks/pre-push", `#!/bin/sh\necho ran >> '${marks}'\n`);
    here.workspace.git("config", "core.hooksPath", here.workspace.at("hooks"));
    here.workspace.put(".git/info/exclude", "hooks\nmarks.txt\n");
    here.workspace.commit("Mine", { "mine.txt": "mine\n" });
    await push("main");
    expect(existsSync(marks)).toBe(false);
  });
});

describe("what access a box was given", () => {
  it("finds out that it may write without writing anything", async () => {
    const before = here.shared.git("for-each-ref");
    await here.exchange().reach(async (repository) => {
      expect(await repository.refusesWriting()).toBeNull();
      expect((await repository.heads()).defaultBranch).toBe("main");
    });
    expect(here.shared.git("for-each-ref")).toBe(before);
  });
});
