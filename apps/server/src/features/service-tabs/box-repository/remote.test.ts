import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitRemote } from "../source/build/git";
import { generateSshKeyPair } from "../source/build/ssh-key";
import { canServeSsh, type SshServer, serveSsh } from "../source/build/ssh-testing";
import { SSH_KEY_CONTEXT } from "../source/stored";
import { cloneRepository } from "./clone";
import { canServeHttps, type HttpsServer, serveHttps } from "./https-testing";
import { pushBranch } from "./push";
import { explainPushFailure, explainRemoteFailure } from "./remote";
import { type LocalSetting, localSetting, publishSomething } from "./testing";

describe("why commits were not sent", () => {
  const porcelain = (reason: string) => [
    "To git.example.com:team/site.git",
    `!\trefs/heads/main:refs/heads/main\t${reason}`,
    "error: failed to push some refs to 'git.example.com:team/site.git'",
  ];

  it.each([
    [
      "a GitHub deploy key",
      [
        "ERROR: The key you are authenticating with has been marked as read only.",
        "fatal: Could not read from remote repository.",
      ],
    ],
    [
      "a GitHub token",
      [
        "remote: Write access to repository not granted.",
        "fatal: unable to access 'https://github.com/team/site.git/': The requested URL returned error: 403",
      ],
    ],
    [
      "a GitHub account",
      [
        "remote: Permission to team/site.git denied to ada.",
        "fatal: unable to access 'https://github.com/team/site.git/': The requested URL returned error: 403",
      ],
    ],
    [
      "a GitLab deploy key",
      [
        "remote: ",
        "remote: ERROR: This deploy key does not have write access to this project.",
        "fatal: Could not read from remote repository.",
      ],
    ],
    [
      "a GitLab token",
      [
        "remote: You are not allowed to push code to this project.",
        "fatal: unable to access 'https://gitlab.com/team/site.git/': The requested URL returned error: 403",
      ],
    ],
    [
      "a Bitbucket access key",
      [
        "repository access denied. access via a deployment key is read-only.",
        "fatal: Could not read from remote repository.",
      ],
    ],
  ])("says that %s may only read", (_whose, tail) => {
    expect(explainPushFailure(tail, "main")).toMatch(
      /^This box's key or token can read the repository and not write to it \(.+\)\. Give it write access/,
    );
  });

  it.each(["(fetch first)", "(non-fast-forward)", "(stale info)"])("knows a branch moved on: %s", (why) => {
    expect(explainPushFailure(porcelain(`[rejected] ${why}`), "main")).toMatch(
      /^main has commits on the repository that this box does not have\. Nothing was pushed\./,
    );
  });

  it("passes on what a server says of a protected branch", () => {
    const tail = [
      "remote: error: GH006: Protected branch update failed for refs/heads/main.",
      "remote: error: Changes must be made through a pull request.",
      ...porcelain("[remote rejected] (protected branch hook declined)"),
    ];
    const message = explainPushFailure(tail, "main");
    expect(message).toContain("The repository refused these commits on main: error: GH006");
    expect(message).toContain("Changes must be made through a pull request.");
    expect(message).toContain("push to another one and open a pull request");
  });

  it("says as much as it knows of anything else", () => {
    expect(
      explainPushFailure(["fatal: unable to access: Could not resolve host: git.example.com"], "main"),
    ).toBe(
      "The repository could not be reached (unable to access: Could not resolve host: git.example.com). Check that this server can reach it, then try again.",
    );
    expect(explainRemoteFailure("access", "")).toMatch(/^The repository refused access, or isn't at that/);
    expect(
      explainPushFailure(
        ["fatal: could not read Username for 'https://git.example.com': terminal prompts disabled"],
        "main",
      ),
    ).toMatch(/^The repository asks for an account, and this box has no token for it\./);
    expect(explainRemoteFailure("unreachable", "The requested URL returned error: 301")).toContain(
      "Use the one it redirects to",
    );
  });
});

/** Each runs dozens of Git processes, which take their time when the machine is busy. */
const REAL_SERVER = { timeout: 30_000 };

describe.skipIf(!canServeSsh)("a repository behind a real SSH server", REAL_SERVER, () => {
  let here: LocalSetting;
  let server: SshServer;
  const writer = generateSshKeyPair("writer");
  const reader = generateSshKeyPair("reader");

  const over = (privateKey: string | null, knownHosts = server.hostLine) =>
    here.exchange({
      remote: {
        url: server.urlOf(here.shared.path),
        sealedKey: privateKey === null ? null : here.secrets.seal(privateKey, SSH_KEY_CONTEXT),
        knownHosts,
      },
      allowProtocols: "ssh",
    });

  beforeEach(async () => {
    here = localSetting();
    publishSomething(here);
    server = await serveSsh(join(here.root, "ssh"));
    // As Git hosts do it: the key itself decides which of Git's two services it may ask for.
    const readOnly = join(here.root, "read-only.sh");
    writeFileSync(
      readOnly,
      [
        "#!/bin/sh",
        'case "$SSH_ORIGINAL_COMMAND" in',
        '  git-upload-pack*) exec git shell -c "$SSH_ORIGINAL_COMMAND" ;;',
        "esac",
        'echo "ERROR: The key you are authenticating with has been marked as read only." >&2',
        "exit 1",
        "",
      ].join("\n"),
    );
    chmodSync(readOnly, 0o755);
    server.accept(writer.publicKey, `restrict,command="${readOnly}" ${reader.publicKey}`);
  });

  afterEach(() => {
    server.stop();
    here.clean();
  });

  it("is read and written to with a key that may", async () => {
    const exchange = over(writer.privateKey);
    expect(await exchange.reach((repository) => repository.refusesWriting())).toBeNull();
    await cloneRepository(exchange, { branch: null, replace: false });
    const commit = here.workspace.commit("Add a page", { "page.php": "<?php\n" });
    await pushBranch(exchange, { to: "updates/december", commit });
    expect(here.shared.git("rev-parse", "refs/heads/updates/december")).toBe(commit);
    // Asking for the right to write left nothing there.
    expect(here.shared.git("for-each-ref", "--format=%(refname:short)").split("\n")).toEqual([
      "main",
      "side",
      "updates/december",
    ]);
  });

  it("is only read with a key that may only read, and says so before anything is sent", async () => {
    const exchange = over(reader.privateKey);
    expect(await exchange.reach((repository) => repository.refusesWriting())).toMatch(
      /^This box's key or token can read the repository and not write to it/,
    );
    await cloneRepository(exchange, { branch: null, replace: false });
    const commit = here.workspace.commit("Add a page", { "page.php": "<?php\n" });
    await expect(pushBranch(exchange, { to: "main", commit })).rejects.toThrow(/marked as read only/);
  });

  it("isn't reached with no key, with one it doesn't know, or when it is another server", async () => {
    const reach = (exchange: ReturnType<typeof over>) => exchange.reach((repository) => repository.heads());
    await expect(reach(over(null))).rejects.toThrow(/refused access.*Permission denied/);
    await expect(reach(over(generateSshKeyPair("nobody").privateKey))).rejects.toThrow(/refused access/);
    await expect(reach(over(writer.privateKey, server.otherHostLine))).rejects.toThrow(/refused access/);
    await expect(reach(over(writer.privateKey, ""))).rejects.toThrow(/Host key verification failed/);
  });
});

describe.skipIf(!canServeHttps)("a repository behind a real HTTPS server", REAL_SERVER, () => {
  let here: LocalSetting;
  let server: HttpsServer;

  const over = (remote: Partial<GitRemote>, path = "shared.git") =>
    here.exchange({ remote: { url: server.urlOf(path), ...remote }, allowProtocols: "https" });

  beforeEach(async () => {
    here = localSetting();
    publishSomething(here);
    server = await serveHttps(join(here.root, "https"), here.root, {
      writers: { "x-token-auth": "writer-token-1234" },
      readers: { ada: "reader/token:5678" },
    });
    vi.stubEnv("GIT_SSL_CAINFO", server.certificate);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server.stop();
    here.clean();
  });

  it("is read and written to with a token that may, under the user name that goes with it", async () => {
    const exchange = over({ token: "writer-token-1234", username: "x-token-auth" });
    expect(await exchange.reach((repository) => repository.refusesWriting())).toBeNull();
    await cloneRepository(exchange, { branch: null, replace: false });
    const commit = here.workspace.commit("Add a page", { "page.php": "<?php\n" });
    await pushBranch(exchange, { to: "main", commit });
    expect(here.shared.git("rev-parse", "refs/heads/main")).toBe(commit);
    expect(new Set(server.users)).toEqual(new Set(["x-token-auth"]));
    const seen = JSON.stringify([here.execs, here.lines, here.workspace.git("config", "--list")]);
    expect(seen).not.toContain("writer-token-1234");
  });

  it("is only read with a token that may only read", async () => {
    const exchange = over({ token: "reader/token:5678", username: "ada" });
    expect(await exchange.reach((repository) => repository.refusesWriting())).toMatch(
      /can read the repository and not write to it \(.*Write access to repository not granted/,
    );
    await cloneRepository(exchange, { branch: null, replace: false });
    const commit = here.workspace.commit("Add a page", { "page.php": "<?php\n" });
    await expect(pushBranch(exchange, { to: "main", commit })).rejects.toThrow(/Give it write access there/);
  });

  it("is written to just the same when its server only hands out what branches are on", async () => {
    const exchange = over({ token: "writer-token-1234", username: "x-token-auth" }, "early/shared.git");
    await cloneRepository(exchange, { branch: null, replace: false });
    const first = here.workspace.commit("Add a page", { "page.php": "<?php\n" });
    await pushBranch(exchange, { to: "updates/december", commit: first });
    here.colleague.git("fetch", "--quiet", "origin");
    here.colleague.git("switch", "--quiet", "--create", "next", "origin/updates/december");
    here.colleague.commit("Go on", { "next.txt": "next\n" });
    here.colleague.git("push", "--quiet", "origin", "next:updates/december");

    // It follows a commit that no branch there is on any more.
    const commit = here.workspace.commit("Fix the page", { "page.php": "<?php echo 1;\n" });
    await pushBranch(exchange, { to: "main", commit });
    expect(here.shared.git("rev-parse", "refs/heads/main")).toBe(commit);
  });

  it("isn't reached without a token, with a wrong one, or at an address that sends elsewhere", async () => {
    const reach = (exchange: ReturnType<typeof over>) => exchange.reach((repository) => repository.heads());
    await expect(reach(over({}))).rejects.toThrow(/asks for an account, and this box has no token/);
    await expect(reach(over({ token: "nothing", username: "ada" }))).rejects.toThrow(
      /refused access.*Authentication failed/,
    );
    const redirected = over({ token: "writer-token-1234", username: "x-token-auth" }, "old/shared.git");
    await expect(reach(redirected)).rejects.toThrow(/has another address than this one/);
    expect(server.users).toEqual([]);
  });
});
