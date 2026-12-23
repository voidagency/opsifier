import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cloneRepository } from "./clone";
import { pushBranch } from "./push";
import { type LocalSetting, localSetting, publishSomething } from "./testing";

let here: LocalSetting;

beforeEach(() => {
  here = localSetting();
});

afterEach(() => {
  here.clean();
});

const clone = (options: { branch?: string | null; replace?: boolean; folder?: string } = {}) =>
  cloneRepository(here.exchange({ folder: options.folder }), {
    branch: options.branch ?? null,
    replace: options.replace ?? false,
  });
const read = (path: string) => readFileSync(here.workspace.at(path), "utf8");

describe("cloning into a box", () => {
  it("checks the default branch out, knows every other, and leaves nothing of the panel behind", async () => {
    const { second, side } = publishSomething(here);
    await clone();

    const { workspace } = here;
    expect(readdirSync(workspace.path).sort()).toEqual([".git", "README.md", "src"]);
    expect(read("src/index.php")).toBe("<?php echo 'hello';\n");
    expect(workspace.git("status", "--porcelain=v1", "--branch")).toBe("## main...origin/main");
    expect(workspace.git("rev-parse", "HEAD")).toBe(second);
    expect(workspace.git("rev-parse", "origin/side")).toBe(side);
    expect(workspace.git("rev-parse", "--abbrev-ref", "origin/HEAD")).toBe("origin/main");
    expect(workspace.git("remote", "get-url", "origin")).toBe(here.url);
    expect(workspace.git("fsck", "--strict")).toBe("");
    // What Git in the console does next, with whatever access it has there.
    expect(workspace.git("fetch", "origin")).toBe("");
    expect(here.lines.at(-1)).toBe(`Checked out main at ${second.slice(0, 10)}`);
    expect(readdirSync(`${here.dataDir}/tmp`)).toEqual([]);
  });

  it("checks another branch out when asked to", async () => {
    const { side } = publishSomething(here);
    await clone({ branch: "side" });
    expect(here.workspace.git("rev-parse", "HEAD")).toBe(side);
    expect(here.workspace.git("status", "--porcelain=v1", "--branch")).toBe("## side...origin/side");
  });

  it("says which branch the repository doesn't have, and changes nothing", async () => {
    publishSomething(here);
    here.workspace.put("notes.txt", "mine\n");
    await expect(clone({ branch: "nope" })).rejects.toThrow("no branch called nope");
    expect(readdirSync(here.workspace.path)).toEqual(["notes.txt"]);
  });

  it("keeps the files that were there, when the repository has no such file", async () => {
    publishSomething(here);
    here.workspace.put("notes.txt", "mine\n");
    here.workspace.put("src/local.php", "mine\n");
    await clone();
    expect(read("notes.txt")).toBe("mine\n");
    expect(here.workspace.git("status", "--porcelain=v1")).toBe("?? notes.txt\n?? src/local.php");
  });

  it("names the files it would have replaced, and leaves the folder as it was", async () => {
    publishSomething(here);
    here.workspace.put("README.md", "my own\n");
    here.workspace.put("src/index.php", "my own\n");
    await expect(clone()).rejects.toThrow(
      /already has README\.md, src\/index\.php, which the repository has too/,
    );
    expect(readdirSync(here.workspace.path).sort()).toEqual(["README.md", "src"]);
    expect(read("README.md")).toBe("my own\n");
    expect(read("src/index.php")).toBe("my own\n");
  });

  it("replaces them when that was chosen, and only them", async () => {
    publishSomething(here);
    here.workspace.put("README.md", "my own\n");
    here.workspace.put("notes.txt", "mine\n");
    await clone({ replace: true });
    expect(read("README.md")).toBe("# Site\n");
    expect(read("notes.txt")).toBe("mine\n");
    expect(here.workspace.git("status", "--porcelain=v1")).toBe("?? notes.txt");
  });

  it("starts an empty repository off, ready for its first commit", async () => {
    here.workspace.put("index.php", "<?php\n");
    await clone({ branch: "trunk" });
    expect(here.workspace.git("symbolic-ref", "HEAD")).toBe("refs/heads/trunk");
    expect(here.lines.at(-1)).toMatch(/^The repository is empty/);

    const commit = here.workspace.commit("First");
    await pushBranch(here.exchange(), { to: "trunk", commit });
    expect(here.shared.git("rev-parse", "refs/heads/trunk")).toBe(commit);
    expect(here.workspace.git("status", "--porcelain=v1", "--branch")).toBe("## trunk...origin/trunk");
  });

  it("refuses a folder that has a repository already", async () => {
    publishSomething(here);
    here.workspace.git("init", "--quiet");
    await expect(clone({ replace: true })).rejects.toThrow("already a repository in this folder");
  });

  it("makes the folder it goes in", async () => {
    publishSomething(here);
    await clone({ folder: "sites/main" });
    expect(read("sites/main/README.md")).toBe("# Site\n");
    expect(readdirSync(here.workspace.path)).toEqual(["sites"]);
  });

  it("takes everything back when it is cancelled on the way", async () => {
    publishSomething(here);
    here.workspace.put("notes.txt", "mine\n");
    const cancel = new AbortController();
    here.onExec.before = ({ command }) => {
      if (command.includes("switch")) {
        cancel.abort(new Error("Cancelled."));
        // Before Docker starts it: how much a command stopped halfway has written is a matter of luck.
        cancel.signal.throwIfAborted();
      }
    };
    await expect(
      cloneRepository(here.exchange({ signal: cancel.signal }), { branch: null, replace: false }),
    ).rejects.toThrow("Cancelled.");
    expect(readdirSync(here.workspace.path)).toEqual(["notes.txt"]);
    expect(readdirSync(`${here.dataDir}/tmp`)).toEqual([]);
  });

  it("says why when the repository can't be read", async () => {
    await expect(
      cloneRepository(here.exchange({ remote: { url: `${here.url}-nowhere` } }), {
        branch: null,
        replace: false,
      }),
    ).rejects.toThrow(/refused access, or isn't at that address/);
    expect(readdirSync(here.workspace.path)).toEqual([]);
  });

  it("tells about submodules and Git LFS, which it doesn't bring", async () => {
    here.colleague.put(".gitattributes", "*.psd filter=lfs diff=lfs merge=lfs -text\n");
    here.colleague.put(".gitmodules", '[submodule "lib"]\n\tpath = lib\n\turl = ../lib.git\n');
    here.colleague.commit("Large things");
    here.colleague.git("push", "--quiet", "origin", "main");
    await clone();
    expect(here.lines.join("\n")).toMatch(/has submodules[\s\S]*kept in Git LFS/);
  });

  it("stops when there is more to bring than it may", async () => {
    const noise = Buffer.from(Array.from({ length: 3_000_000 }, () => Math.floor(Math.random() * 256)));
    here.colleague.commit("A large file", { "large.bin": noise });
    here.colleague.git("push", "--quiet", "origin", "main");
    const exchange = here.exchange({ maxBytes: 1_000_000 });
    await expect(cloneRepository(exchange, { branch: null, replace: false })).rejects.toThrow(
      /too large|more than 1\.0 MB/,
    );
    expect(readdirSync(here.workspace.path)).toEqual([]);
  });
});
