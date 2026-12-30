import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { AppDeps } from "../../core/context";
import type { AppError } from "../../core/errors";
import { Secrets } from "../../core/secrets";
import { realTools } from "../../core/tools";
import type { GitRemote } from "../service-tabs/source/build/git";
import { readCommit, readRefs } from "./source";

const FILE = { allowProtocols: "file" };

let root: string;
let origin: string;
let deps: Pick<AppDeps, "config" | "secrets" | "tools">;
let remote: GitRemote;

const git = (...args: string[]) =>
  execFileSync("git", args, {
    cwd: origin,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
      HOME: "/nonexistent",
    },
  }).trim();

function commit(content: string): string {
  writeFileSync(join(origin, "Dockerfile"), content);
  git("add", ".");
  git("commit", "--quiet", "-m", "change");
  return git("rev-parse", "HEAD");
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "opsifier-image-source-"));
  origin = join(root, "origin");
  mkdirSync(origin);
  git("init", "--quiet", "--initial-branch=main", ".");
  deps = {
    config: { dataDir: join(root, "data") } as AppDeps["config"],
    secrets: new Secrets(randomBytes(32)),
    tools: realTools,
  };
  remote = { url: `file://${origin}`, sealedKey: null, token: null, knownHosts: "" };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it("lists the branches and tags of a real repository, an annotated tag with its commit", async () => {
  const first = commit("FROM scratch\n");
  git("tag", "v1.0.0");
  git("tag", "--annotate", "-m", "Second", "v1.0.1");
  git("branch", "lot/two");
  const second = commit("FROM scratch\nLABEL a=b\n");
  // Neither a branch nor a tag, as the requests of a Git host.
  git("update-ref", "refs/pull/1/head", first);
  expect(git("rev-parse", "v1.0.1")).not.toBe(first);

  const { refs, cut } = await readRefs(deps, remote, FILE);
  expect(cut).toBe(false);
  expect(refs.sort((one, other) => one.name.localeCompare(other.name))).toEqual([
    { kind: "branch", name: "lot/two", commit: first },
    { kind: "branch", name: "main", commit: second },
    { kind: "tag", name: "v1.0.0", commit: first },
    { kind: "tag", name: "v1.0.1", commit: first },
  ]);
  expect(await readCommit(deps, remote, { kind: "tag", name: "v1.0.1" }, FILE)).toBe(first);
  expect(await readCommit(deps, remote, { kind: "branch", name: "main" }, FILE)).toBe(second);
});

it("tells a name that is not there from a repository that can't be read", async () => {
  commit("FROM scratch\n");
  git("branch", "team/main");
  const codeOf = (work: Promise<unknown>) => work.then(String, (error: AppError) => error.code);
  // A branch whose name ends the same is another branch.
  git("branch", "--move", "main", "trunk");
  expect(await codeOf(readCommit(deps, remote, { kind: "branch", name: "main" }, FILE))).toBe("ref_missing");
  expect(await codeOf(readCommit(deps, remote, { kind: "tag", name: "trunk" }, FILE))).toBe("ref_missing");
  const nowhere = { ...remote, url: `file://${root}/nowhere` };
  expect(await codeOf(readRefs(deps, nowhere, FILE))).toBe("repository_access");
});
