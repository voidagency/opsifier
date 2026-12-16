import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ActionEntry,
  ActionPage,
  BoxRepository,
  BoxRepositoryStatus,
  ServiceDetail,
} from "@opsifier/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PASSWORD } from "../../../apps/server/src/testing/harness";
import { type LivePanel, startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

let panel: LivePanel;
let folder: string;
let cli: TestedCli;

const BOX = "/api/v1/projects/lab/services/site/box";
const ADDRESS = "https://github.com/example/site.git";
const ADA = "Ada Lovelace <ada@example.com>";
/** Nobody's key: the right shape, then 32 times the same byte. */
const HOST_KEY = `ssh-ed25519 ${Buffer.concat([
  Buffer.from([0, 0, 0, 11]),
  Buffer.from("ssh-ed25519"),
  Buffer.from([0, 0, 0, 32]),
  Buffer.alloc(32, 7),
]).toString("base64")}`;

beforeAll(async () => {
  panel = await startLivePanel();
  const { token: key } = await panel.createKey({ name: "git", level: "write" });
  folder = await mkdtemp(join(tmpdir(), "opsifier-git-"));
  cli = cliFor({ url: panel.url, key }, folder, (code) =>
    panel.session("POST", `/api/v1/auth/cli/requests/${code}/approve`, { currentPassword: TEST_PASSWORD }),
  );
  await cli.run(["create", "lab/site", "--box", "drupal"]);
});

afterAll(async () => {
  await panel.close();
  await rm(folder, { recursive: true, force: true });
});

const git = (...argv: string[]) => cli.run(["git", ...argv]);
const linkOf = async () => (await panel.session<BoxRepository>("GET", `${BOX}/repository`)).body.link;
const workingCopyOf = async () =>
  (await panel.session<BoxRepositoryStatus>("GET", `${BOX}/repository/status`)).body.workingCopy;
const actionsOf = async (type: string) =>
  (await panel.session<ActionPage>("GET", `/api/v1/actions?type=${type}&limit=100`)).body.items;

describe("the link to a repository", () => {
  it("is made by a person, never with an API key", async () => {
    const result = await git("link", "lab/site", ADDRESS);

    expect(result.code).toBe(3);
    expect(errorOf(result).hint).toContain("opsifier login --web");
    expect(await linkOf()).toBeNull();
  });

  it("says what comes next, and does not talk of cloning before it is made", async () => {
    await cli.signIn();
    await cli.run(["deploy", "lab/site", "--wait"]);

    const before = await git("lab/site", "--text");
    expect(before.stdout).toContain("opsifier git link");
    expect(before.stdout).toContain("No repository in /workspace yet.");
    expect(before.stdout).not.toContain("git clone");
    const commit = await git("commit", "lab/site", "-m", "Nothing", "--all");
    expect(commit.code).toBe(6);
    expect(errorOf(commit).code).toBe("no_repository");

    const linked = await git("link", "lab/site", ADDRESS, "--folder", "/workspace/", "--text");
    expect(linked.code).toBe(0);
    expect(linked.stdout).toContain("opsifier git token lab/site");
    expect(await linkOf()).toMatchObject({ url: ADDRESS, folder: ".", transport: "https" });
    expect((await git("lab/site", "--text")).stdout).toContain("opsifier git clone lab/site");
  });

  it("never takes a password in the address, nor repeats it", async () => {
    const result = await git("link", "lab/site", "https://ada:hunter2@github.com/example/site.git");

    expect(result.code).toBe(2);
    expect(result.stdout + result.stderr).not.toContain("hunter2");
    expect((await linkOf())?.url).toBe(ADDRESS);
  });

  it("makes no key for an address that opens with a token", async () => {
    for (const flags of [[], ["--new"], ["--new", "--yes"]]) {
      const result = await git("key", "lab/site", ...flags);

      expect(result.code).toBe(6);
      expect(errorOf(result).message).toContain("opsifier git token lab/site");
    }
    expect((await linkOf())?.sshKey).toBeNull();
  });
});

describe("cloning", () => {
  it("keeps files that are in the way until it is told, and confirmed, to replace them", async () => {
    const refused = await git("clone", "lab/site");
    expect(refused.code).toBe(1);
    expect(errorOf(refused).message).toContain("composer.json");

    expect((await git("clone", "lab/site", "--replace")).code).toBe(2);
    expect(await workingCopyOf()).toBeNull();
    expect(await actionsOf("box.repository-clone")).toHaveLength(1);
  });

  it("brings the branch in, and tells of a start hook that ran too early", async () => {
    const result = await git("clone", "lab/site", "--replace", "--yes", "--text");

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("opsifier restart lab/site --wait");
    expect(await workingCopyOf()).toMatchObject({ branch: "main", ahead: 0, behind: 0 });
    expect((await git("lab/site", "--text")).stdout).toContain("main, level with the repository's main");
  });
});

describe("a change in the workspace", () => {
  it("is seen, and shown line by line", async () => {
    await cli.run(["deps", "check", "lab/site"]);
    await cli.run(["deps", "update", "lab/site", "--vulnerable", "--folder", "."]);

    const status = jsonOf<{ status: BoxRepositoryStatus }>(await git("lab/site")).status;
    expect(status.workingCopy?.changes.map(({ path }) => path)).toEqual(["composer.lock"]);
    const diff = await git("diff", "lab/site", "composer.lock", "--text");
    expect(diff.stdout).toContain('+            "version": "1.4.3"');
    expect((await git("diff", "lab/site", "README.md")).code).toBe(5);
  });

  it("is committed with a message, chosen files and an author", async () => {
    expect((await git("commit", "lab/site", "--all")).code).toBe(2);
    expect((await git("commit", "lab/site", "-m", "Update")).code).toBe(2);
    const nameless = await git("commit", "lab/site", "-m", "Update", "--all");
    expect(nameless.code).toBe(2);
    expect(errorOf(nameless).message).toContain("--author");
    expect((await git("commit", "lab/site", "-m", "Update", "--all", "--author", "Ada")).code).toBe(2);

    const done = await git(
      "commit",
      "lab/site",
      "-m",
      "Update what is vulnerable",
      "-m",
      "Two packages.",
      "--file",
      "composer.lock",
      "--author",
      ADA,
    );

    expect(done.code).toBe(0);
    const copy = await workingCopyOf();
    expect(copy).toMatchObject({ ahead: 1, changes: [] });
    expect(copy?.commits.at(0)).toMatchObject({
      subject: "Update what is vulnerable",
      author: "Ada Lovelace",
    });
  });
});

describe("pushing", () => {
  it("says what goes where, and waits to be confirmed", async () => {
    const refused = await git("push", "lab/site");

    expect(refused.code).toBe(2);
    expect(errorOf(refused).message).toContain(`branch main of ${ADDRESS}`);
    expect(await actionsOf("box.repository-push")).toEqual([]);
  });

  it("is never done with an API key, even a confirmed one", async () => {
    const result = await cli.run(["git", "push", "lab/site", "--yes"], {
      credentialsFile: join(folder, "key-only.json"),
    });

    expect(result.code).toBe(3);
    expect(await actionsOf("box.repository-push")).toEqual([]);
  });

  it("goes through with a token, which is asked for and never printed", async () => {
    const saved = await cli.run(["git", "token", "lab/site"], {
      readSecret: async () => "example-token-123",
    });
    expect(saved.code).toBe(0);
    expect(saved.stdout + saved.stderr).not.toContain("example-token-123");
    expect((await linkOf())?.token?.username).toBe("x-access-token");
    expect(jsonOf(await git("test", "lab/site"))).toMatchObject({ read: true, write: true });

    const pushed = await git("push", "lab/site", "--yes");
    expect(pushed.code).toBe(0);
    expect(jsonOf<ActionEntry>(pushed)).toMatchObject({ status: "succeeded", origin: "session" });
    expect((await workingCopyOf())?.ahead).toBe(0);
  });

  it("starts nothing when the repository has every commit", async () => {
    const result = await git("push", "lab/site", "--yes", "--text");

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Nothing to push");
    expect(await actionsOf("box.repository-push")).toHaveLength(1);
  });

  it("makes the branch on the repository when it is new there", async () => {
    expect((await git("branch", "lab/site", "updates/december", "--create")).code).toBe(0);
    expect((await workingCopyOf())?.branch).toBe("updates/december");

    expect((await git("push", "lab/site", "--yes")).code).toBe(0);
    expect((await git("test", "lab/site")).stdout).toContain("updates/december");
  });
});

describe("another address", () => {
  it("over SSH takes a key made for this box, and no token", async () => {
    const unknown = await git("link", "lab/site", "git@git.example.com:example/site.git", "--text");
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain("Known hosts");
    expect((await linkOf())?.url).toBe(ADDRESS);

    await panel.session("POST", "/api/v1/settings/known-hosts", {
      host: "git.example.com",
      publicKey: HOST_KEY,
    });
    const linked = await git("link", "lab/site", "git@git.example.com:example/site.git", "--text");
    expect(linked.code, linked.stderr).toBe(0);
    expect(linked.stdout).toContain("opsifier git key lab/site");
    expect(await linkOf()).toMatchObject({ transport: "ssh", sshKey: null, token: null });

    const token = await cli.run(["git", "token", "lab/site"], {
      readSecret: async () => {
        throw new Error("Nothing should be asked for.");
      },
    });
    expect(token.code).toBe(6);
    expect(errorOf(token).message).toContain("opsifier git key lab/site");
  });

  it("keeps the key it has until a new one is asked for and confirmed", async () => {
    const first = await git("key", "lab/site", "--new", "--text");
    expect(first.code).toBe(0);
    expect(first.stdout).toMatch(/^ssh-/);
    const shown = (await linkOf())?.sshKey?.publicKey;

    await git("key", "lab/site");
    expect((await linkOf())?.sshKey?.publicKey).toBe(shown);
    expect((await git("key", "lab/site", "--new")).code).toBe(2);
    expect((await linkOf())?.sshKey?.publicKey).toBe(shown);

    expect((await git("key", "lab/site", "--new", "--yes")).code).toBe(0);
    expect((await linkOf())?.sshKey?.publicKey).not.toBe(shown);
  });

  it("at Bitbucket Cloud says what a key can't do there", async () => {
    await panel.session("POST", "/api/v1/settings/known-hosts", {
      host: "ssh.bitbucket.org",
      publicKey: HOST_KEY,
    });
    const linked = await git("link", "lab/site", "git@ssh.bitbucket.org:example/site.git", "--text");
    expect(linked.code, linked.stderr).toBe(0);
    expect(linked.stdout).toContain("an access key only reads");

    const key = await git("key", "lab/site", "--text");
    expect(key.stdout).toMatch(/^ssh-/);
    expect(key.stdout).toContain("so that the box can read it");
    expect(key.stdout).toContain("https:// address, then opsifier git token lab/site");

    const https = await git("link", "lab/site", "https://bitbucket.org/example/site.git", "--text");
    expect(https.stdout).not.toContain("only reads");
  });

  it("is forgotten once confirmed, the files left where they are", async () => {
    expect((await git("unlink", "lab/site")).code).toBe(2);
    expect((await git("unlink", "lab/site", "--yes")).code).toBe(0);

    expect(await linkOf()).toBeNull();
    expect(await workingCopyOf()).not.toBeNull();
  });
});

describe("a service without a workspace", () => {
  it("is told so, whatever is asked of it", async () => {
    for (const argv of [["shop/web"], ["test", "shop/web"], ["clone", "shop/web"], ["pull", "shop/web"]]) {
      const result = await git(...argv);

      expect(result.code, argv.join(" ")).toBe(5);
      expect(errorOf(result).code, argv.join(" ")).toBe("not_a_box");
    }
    const app = await panel.session<ServiceDetail>("GET", "/api/v1/projects/shop/services/web");
    expect(app.body.type).toBe("app");
  });
});
