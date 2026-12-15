import type {
  ActionEntry,
  ActionPage,
  BoxRepository,
  BoxRepositoryAccess,
  BoxRepositoryStatus,
  BoxWorkingCopy,
  CreatedApiKey,
  RepositoryDiff,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakeTools } from "../../../core/tools";
import {
  apiErrorOf,
  type CallResult,
  call,
  createTestContext,
  setupAdmin,
  signInMember,
  TEST_ORIGIN,
  type TestContext,
} from "../../../testing/harness";
import { addKnownHost } from "../../known-hosts/service";
import { serviceRedactor } from "../../services/masking";
import { findService, saveServiceSpec } from "../../services/repo";

const BOX = "/projects/shop/services/dev";
const REPOSITORY = `${BOX}/box/repository`;
const TARGET = { projectName: "shop", serviceName: "dev" };
const SSH = "git@git.example.com:team/site.git";
const HTTPS = "https://git.example.com/team/site.git";
const HOST_KEY = `ssh-ed25519 ${Buffer.concat([
  Buffer.from([0, 0, 0, 11]),
  Buffer.from("ssh-ed25519"),
  Buffer.from([0, 0, 0, 32]),
  Buffer.alloc(32, 1),
]).toString("base64")}`;

type Finished = ActionEntry & { log: string };
type Send = <T = unknown>(path: string, method?: string, body?: unknown) => Promise<CallResult<T>>;

let context: TestContext;
let admin: string;

const as =
  (cookie: string): Send =>
  (path, method = "GET", body) =>
    call(context.app, `/api/v1${path}`, { method, body, cookie, origin: TEST_ORIGIN });

const api: Send = (path, method, body) => as(admin)(path, method, body);

const member = async (role: "viewer" | "operator" | "maintainer"): Promise<Send> =>
  as(await signInMember(context.app, admin, `${role}@example.com`, [{ project: "shop", role }]));

async function finish(accepted: CallResult<unknown>): Promise<Finished> {
  if (accepted.status !== 202) {
    throw new Error(`Answered ${accepted.status}: ${JSON.stringify(accepted.body)}`);
  }
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const { body } = await api<Finished>(`/actions/${(accepted.body as ActionEntry).id}`);
    if (body.status !== "queued" && body.status !== "running") {
      return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("The action did not finish");
}

const run = async (path: string, body: unknown = {}): Promise<Finished> =>
  finish(await api(path, "POST", body));

const trustHost = (): void => {
  addKnownHost(context.deps, { host: "git.example.com", port: 22, publicKey: HOST_KEY }, "admin@example.com");
};

const settings = async () => (await api<BoxRepository>(REPOSITORY)).body;
const link = (url: string, folder = ".") => api<BoxRepository>(REPOSITORY, "PUT", { url, folder });
const saveToken = (token: string, username = "bot") =>
  api<BoxRepository>(`${REPOSITORY}/token`, "PUT", { username, token });

async function workingCopy(): Promise<BoxWorkingCopy> {
  const { body } = await api<BoxRepositoryStatus>(`${REPOSITORY}/status`);
  if (body.workingCopy === null) {
    throw new Error(`No repository: ${JSON.stringify(body.problem)}`);
  }
  return body.workingCopy;
}

const commit = async (paths: string[], message = "Update the packages") => {
  const { branch, head } = await workingCopy();
  return run(`${REPOSITORY}/commit`, {
    paths,
    message,
    author: { name: "Ada", email: "ada@example.com" },
    branch,
    head,
  });
};

const push = async (to: string) => run(`${REPOSITORY}/push`, { to, commit: (await workingCopy()).head });

/** Everything a person would do to change two files of the site: one package is updated. */
async function updateAPackage(): Promise<void> {
  await run(`${BOX}/box/dependencies/check`);
  await run(`${BOX}/box/dependencies/update`, {
    folder: ".",
    manager: "composer",
    packages: [{ name: "example/http-client" }],
  });
}

/** A line of the box's output, as the panel shows it. */
const shown = (text: string): string => serviceRedactor(context.deps, TARGET).apply(text);

beforeEach(async () => {
  context = await createTestContext();
  admin = await setupAdmin(context.app);
  await api("/projects", "POST", { name: "shop" });
  await api("/projects/shop/box", "POST", { name: "dev", preset: null });
  const modules = { php: { version: "8.4", extensions: ["composer"] }, node: { version: "24" } };
  expect((await api(`${BOX}/box/modules`, "PUT", modules)).status).toBe(200);
});

afterEach(async () => {
  await context.close();
});

describe("the repository of a box", () => {
  it("starts with none, and is only there for a box", async () => {
    expect(await settings()).toEqual({ unavailable: "not_deployed", link: null, simulated: true });
    await api("/projects/shop/services", "POST", { name: "web" });
    for (const path of ["", "/status"]) {
      expect((await api(`/projects/shop/services/web/box/repository${path}`)).status).toBe(404);
    }
  });

  it("keeps its address and its folder, and says who linked it", async () => {
    const saved = await link(HTTPS, "site");
    expect(saved.status).toBe(200);
    expect(saved.body.link).toEqual({
      url: HTTPS,
      folder: "site",
      transport: "https",
      sshKey: null,
      token: null,
    });
    expect(await settings()).toEqual(saved.body);
    const { body } = await api<ActionPage>("/actions?limit=1");
    expect(body.items[0]).toMatchObject({
      type: "box.repository",
      title: "Link git.example.com/team/site to shop/dev",
      status: "succeeded",
      actorEmail: "admin@example.com",
    });

    expect((await api<BoxRepository>(REPOSITORY, "DELETE")).body.link).toBeNull();
    const again = await api(REPOSITORY, "DELETE");
    expect([again.status, apiErrorOf(again).code]).toEqual([409, "repository_not_linked"]);
  });

  it("only takes an SSH address once its server is known", async () => {
    const refused = await link(SSH);
    expect(refused.status).toBe(400);
    expect(apiErrorOf(refused)).toMatchObject({
      code: "ssh_host_unknown",
      fields: { url: expect.stringContaining("known hosts") },
    });
    trustHost();
    expect((await link(SSH)).body.link).toMatchObject({ url: SSH, transport: "ssh" });
  });

  it.each([
    ["a file of this server", "file:///etc"],
    ["a password in the address", "https://ada:secret@git.example.com/team/site.git"],
    ["an address without encryption", "http://git.example.com/team/site.git"],
  ])("refuses %s", async (_what, url) => {
    expect((await link(url)).status).toBe(400);
  });

  it("refuses a folder outside the workspace", async () => {
    expect((await link(HTTPS, "../other")).status).toBe(400);
  });

  it("makes a key whose private half it never shows", async () => {
    trustHost();
    await link(SSH);
    const made = await api<BoxRepository>(`${REPOSITORY}/ssh-key`, "POST");
    const first = made.body.link?.sshKey;
    expect(first?.publicKey).toMatch(/^ssh-ed25519 \S+ opsifier-shop-dev$/);
    expect(first?.fingerprint).toMatch(/^SHA256:/);
    expect(JSON.stringify(made.body)).not.toContain("PRIVATE");

    const second = (await api<BoxRepository>(`${REPOSITORY}/ssh-key`, "POST")).body.link?.sshKey;
    expect(second?.publicKey).not.toBe(first?.publicKey);

    expect((await api<BoxRepository>(`${REPOSITORY}/ssh-key`, "DELETE")).body.link?.sshKey).toBeNull();
    expect((await api(`${REPOSITORY}/ssh-key`, "DELETE")).status).toBe(404);
  });

  it("keeps a token it never shows, and hides it from every output, even once replaced", async () => {
    await link(HTTPS);
    const saved = await saveToken("first-token-1234");
    expect(saved.body.link?.token).toEqual({ username: "bot", savedAt: expect.any(String) });
    expect(JSON.stringify(saved.body)).not.toContain("first-token-1234");
    const basic = Buffer.from("bot:first-token-1234").toString("base64");
    expect(shown(`first-token-1234 ${basic}`)).not.toMatch(/first-token|Ym90/);

    await saveToken("second-token-5678");
    expect(shown("first-token-1234 second-token-5678")).not.toMatch(/token-/);
    expect((await api<BoxRepository>(`${REPOSITORY}/token`, "DELETE")).body.link?.token).toBeNull();
    expect(shown("first-token-1234 second-token-5678")).not.toMatch(/token-/);
    expect((await api(`${REPOSITORY}/token`, "DELETE")).status).toBe(404);
  });

  it("keeps the credentials for the same repository written another way, and for no other", async () => {
    trustHost();
    await link(HTTPS);
    await saveToken("first-token-1234");
    const { body } = await api<BoxRepository>(`${REPOSITORY}/ssh-key`, "POST");

    const other = await link(SSH, "site");
    expect(other.body.link).toEqual({ ...body.link, url: SSH, folder: "site", transport: "ssh" });

    const moved = await link("https://git.example.com/team/another.git");
    expect(moved.body.link).toMatchObject({ sshKey: null, token: null });
    expect(shown("first-token-1234")).not.toContain("first-token");
  });

  it("leaves the credentials behind when the box is copied, or moved to another project", async () => {
    trustHost();
    await link(SSH, "site");
    await api(`${REPOSITORY}/ssh-key`, "POST");
    await saveToken("first-token-1234");
    const address = { url: SSH, folder: "site", transport: "ssh", sshKey: null, token: null };
    const linkOf = async (project: string, name: string) =>
      (await api<BoxRepository>(`/projects/${project}/services/${name}/box/repository`)).body.link;

    const copied = await run("/projects/shop/duplicate", { name: "copy", data: "none", deploy: false });
    expect(copied.status).toBe("succeeded");
    expect(await linkOf("copy", "dev")).toEqual(address);

    expect((await api(`${BOX}/rename`, "POST", { projectName: "shop", name: "two" })).status).toBe(200);
    expect(await linkOf("shop", "two")).toMatchObject({ sshKey: {}, token: { username: "bot" } });
    await api("/projects", "POST", { name: "other" });
    const moved = await api("/projects/shop/services/two/rename", "POST", {
      projectName: "other",
      name: "two",
    });
    expect(moved.status).toBe(200);
    expect(await linkOf("other", "two")).toEqual(address);
  });

  it("asks for an address before a credential", async () => {
    for (const [path, method, body] of [
      ["/ssh-key", "POST", undefined],
      ["/token", "PUT", { username: "bot", token: "first-token-1234" }],
      ["/test", "POST", undefined],
    ] as const) {
      const refused = await api(`${REPOSITORY}${path}`, method, body);
      expect([refused.status, apiErrorOf(refused).code]).toEqual([409, "repository_not_linked"]);
    }
  });
});

describe("testing the access", () => {
  const tools = () => context.deps.tools as FakeTools;
  const test = () => api<BoxRepositoryAccess>(`${REPOSITORY}/test`, "POST");

  it("says what the credential may do, and which branches there are", async () => {
    trustHost();
    await link(SSH);
    const early = await test();
    expect([early.status, apiErrorOf(early).code]).toEqual([409, "repository_key_missing"]);

    await api(`${REPOSITORY}/ssh-key`, "POST");
    expect((await test()).body).toEqual({
      read: true,
      write: true,
      detail: "",
      defaultBranch: "main",
      branches: ["main", "develop"],
    });
    // Found out without writing anything.
    const pushes = tools()
      .callsTo("git")
      .filter(({ args }) => args.includes("push"));
    expect(pushes.map(({ args }) => args.includes("--dry-run"))).toEqual([true]);
  });

  it("reads what anybody can over HTTPS, and takes a token to write there", async () => {
    await link(HTTPS);
    expect((await test()).body).toMatchObject({
      read: true,
      write: false,
      detail: expect.stringContaining("asks for an account"),
      branches: ["main", "develop"],
    });
    await saveToken("first-token-1234");
    expect((await test()).body).toMatchObject({ read: true, write: true, detail: "" });
  });

  it("tells a credential that may only read from one that gets nowhere", async () => {
    await link(HTTPS);
    tools().handler = ({ args }) =>
      args.includes("push")
        ? { exitCode: 128, tail: ["remote: Write access to repository not granted.", "fatal: error: 403"] }
        : undefined;
    expect((await test()).body).toMatchObject({
      read: true,
      write: false,
      detail: expect.stringContaining("can read the repository and not write to it"),
    });

    tools().handler = ({ args }) =>
      args.includes("ls-remote")
        ? { exitCode: 128, tail: ["fatal: Authentication failed for 'https://git.example.com/'"] }
        : undefined;
    expect((await test()).body).toEqual({
      read: false,
      write: null,
      detail: expect.stringContaining("refused access"),
      defaultBranch: null,
      branches: [],
    });
  });
});

describe("working on the repository", () => {
  beforeEach(async () => {
    await run(`${BOX}/deploy`);
    await link(HTTPS);
    await saveToken("first-token-1234");
  });

  it("goes from a clone to commits on the repository", async () => {
    const before = await api<BoxRepositoryStatus>(`${REPOSITORY}/status`);
    expect(before.body).toMatchObject({
      folder: ".",
      workingCopy: null,
      problem: { code: "no_repository" },
    });

    // The box already has a site, which the repository has too.
    const stopped = await run(`${REPOSITORY}/clone`);
    expect(stopped).toMatchObject({
      type: "box.repository-clone",
      title: "Clone the repository into shop/dev",
      status: "failed",
      error: expect.stringContaining("The workspace already has composer.json, composer.lock"),
    });
    expect((await run(`${REPOSITORY}/clone`, { replace: true })).log).toContain("Checked out main at");
    expect(await workingCopy()).toMatchObject({
      branch: "main",
      follows: "main",
      ahead: 0,
      behind: 0,
      origin: "git.example.com/team/site",
      matchesLink: true,
      changes: [],
      commits: [],
      branches: [
        { name: "main", local: true, remote: true },
        { name: "develop", local: false, remote: true },
      ],
    });

    await updateAPackage();
    const { changes } = await workingCopy();
    expect(changes).toEqual([{ path: "composer.lock", kind: "modified", committable: true }]);
    const { body: diff } = await api<RepositoryDiff>(`${REPOSITORY}/diff?path=composer.lock`);
    expect(diff).toMatchObject({ kind: "modified", binary: false, truncated: false });
    expect(diff.text).toContain('-            "version": "3.1.0",\n+            "version": "3.2.0",');

    const made = await commit(["composer.lock"]);
    expect(made).toMatchObject({
      type: "box.repository-commit",
      title: "Commit 1 file in shop/dev",
      status: "succeeded",
    });
    expect(made.log).toContain("M composer.lock");
    expect(await workingCopy()).toMatchObject({
      ahead: 1,
      changes: [],
      commits: [{ subject: "Update the packages", author: "Ada" }],
    });

    const sent = await push("updates/december");
    expect(sent).toMatchObject({
      type: "box.repository-push",
      title: "Push commits to updates/december from shop/dev",
      status: "succeeded",
    });
    expect(sent.log).toContain("Created the branch updates/december on the repository");
    expect(sent.log).not.toContain("first-token-1234");
    expect((await api<BoxRepositoryAccess>(`${REPOSITORY}/test`, "POST")).body.branches).toContain(
      "updates/december",
    );
    // It waits nowhere any more, whichever branch it went to.
    expect(await workingCopy()).toMatchObject({ follows: "main", ahead: 1, commits: [] });
    expect((await push("main")).log).toContain("main went from");
    expect(await workingCopy()).toMatchObject({ ahead: 0, behind: 0 });
  });

  it("changes branches, and makes them", async () => {
    await run(`${REPOSITORY}/clone`, { replace: true });
    const switched = await run(`${REPOSITORY}/branch`, { name: "develop" });
    expect(switched).toMatchObject({
      type: "box.repository-switch",
      title: "Switch to develop in shop/dev",
      status: "succeeded",
    });
    expect(await workingCopy()).toMatchObject({ branch: "develop", follows: "develop" });

    const made = await run(`${REPOSITORY}/branch`, { name: "updates/december", create: true });
    expect(made.title).toBe("Create the branch updates/december in shop/dev");
    expect(await workingCopy()).toMatchObject({ branch: "updates/december", follows: null });
    expect((await run(`${REPOSITORY}/branch`, { name: "nowhere" })).error).toContain(
      "no branch called nowhere",
    );
  });

  it("gets what another box sent", async () => {
    await api("/projects/shop/box", "POST", { name: "two", preset: null });
    const modules = { php: { version: "8.4", extensions: ["composer"] }, node: { version: "24" } };
    await api("/projects/shop/services/two/box/modules", "PUT", modules);
    await run("/projects/shop/services/two/deploy");
    const other = "/projects/shop/services/two/box/repository";
    await api(other, "PUT", { url: HTTPS });
    await run(`${other}/clone`, { replace: true });

    await run(`${REPOSITORY}/clone`, { replace: true });
    await updateAPackage();
    await commit(["composer.lock"]);
    await push("main");

    const pulled = await run(`${other}/pull`);
    expect(pulled).toMatchObject({
      type: "box.repository-pull",
      title: "Pull from the repository into shop/two",
      status: "succeeded",
    });
    expect(pulled.log).toContain("main is up to date, with 1 new commit");
    expect((await run(`${other}/pull`)).log).toContain("main is up to date");
  });

  it("does nothing when the box was linked to another repository in the meantime", async () => {
    const held = context.deps.actions.enqueue({
      type: "test.hold",
      title: "Hold the queue",
      ...TARGET,
      run: () => new Promise((resolve) => setTimeout(resolve, 50)),
    });
    const waiting = await api(`${REPOSITORY}/clone`, "POST", { replace: true });
    await link("https://git.example.com/team/another.git");
    expect(held.status).not.toBe("failed");
    expect(await finish(waiting)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("linked to another repository"),
    });
  });

  it("says when there are no changes to show", async () => {
    await run(`${REPOSITORY}/clone`, { replace: true });
    expect((await api(`${REPOSITORY}/diff?path=composer.lock`)).status).toBe(404);
    expect((await api(`${REPOSITORY}/diff?path=../etc/passwd`)).status).toBe(400);
  });

  it("asks nothing of a box that does not run", async () => {
    await run(`${BOX}/stop`);
    expect((await settings()).unavailable).toBe("not_running");
    for (const [path, method, body] of [
      ["/status", "GET", undefined],
      ["/diff?path=README.md", "GET", undefined],
      ["/clone", "POST", {}],
      ["/pull", "POST", undefined],
      ["/branch", "POST", { name: "main" }],
    ] as const) {
      const refused = await api(`${REPOSITORY}${path}`, method, body);
      expect([refused.status, apiErrorOf(refused).code]).toEqual([409, "box_not_running"]);
    }
    // The repository is reached from the panel, so this works all the same.
    expect((await api<BoxRepositoryAccess>(`${REPOSITORY}/test`, "POST")).body.read).toBe(true);
  });
});

describe("who can", () => {
  const SHA = "a".repeat(40);
  const author = { name: "Ada", email: "ada@example.com" };
  const SETTINGS = [
    ["PUT", "", { url: HTTPS }],
    ["PUT", "/token", { username: "bot", token: "first-token-1234" }],
    ["DELETE", "/token", undefined],
    ["POST", "/ssh-key", undefined],
    ["DELETE", "/ssh-key", undefined],
    ["DELETE", "", undefined],
  ] as const;
  const WORK = [
    ["GET", "", undefined],
    ["GET", "/status", undefined],
    ["GET", "/diff?path=README.md", undefined],
    ["POST", "/test", undefined],
    ["POST", "/clone", {}],
    ["POST", "/pull", undefined],
    ["POST", "/branch", { name: "main" }],
    ["POST", "/commit", { paths: ["README.md"], message: "Say it", author, branch: "main", head: SHA }],
  ] as const;
  const PUSH = ["POST", "/push", { to: "main", commit: SHA }] as const;
  type Request = readonly [method: string, path: string, body: unknown];

  const refusedTo = async (send: Send, requests: readonly Request[]): Promise<string[]> => {
    const refused: string[] = [];
    for (const [method, path, body] of requests) {
      if ((await send(`${REPOSITORY}${path}`, method, body)).status === 403) {
        refused.push(`${method} ${path}`);
      }
    }
    return refused;
  };
  const namesOf = (requests: readonly Request[]) => requests.map(([method, path]) => `${method} ${path}`);

  beforeEach(async () => {
    await run(`${BOX}/deploy`);
    await link(HTTPS);
  });

  it("shows nothing of it to a viewer", async () => {
    const all = [...WORK, PUSH, ...SETTINGS];
    expect(await refusedTo(await member("viewer"), all)).toEqual(namesOf(all));
  });

  it("leaves what the box is linked to, and its credentials, to maintainers", async () => {
    const operator = await member("operator");
    expect(await refusedTo(operator, [...WORK, PUSH])).toEqual([]);
    expect(await refusedTo(operator, SETTINGS)).toEqual(namesOf(SETTINGS));
    expect(await refusedTo(await member("maintainer"), [...WORK, PUSH, ...SETTINGS])).toEqual([]);
  });

  it("has somebody signed in send the commits and decide where they go, never an API key", async () => {
    const { body } = await api<CreatedApiKey>("/me/api-keys", "POST", {
      name: "ci",
      level: "write",
      projects: null,
    });
    const key: Send = (path, method = "GET", sent) =>
      call(context.app, `/api/v1${path}`, {
        method,
        body: sent,
        headers: { authorization: `Bearer ${body.token}` },
      });
    expect(await refusedTo(key, WORK)).toEqual([]);
    expect(await refusedTo(key, [PUSH, ...SETTINGS])).toEqual(namesOf([PUSH, ...SETTINGS]));
  });

  it("leaves a box that reaches the server to administrators", async () => {
    const maintainer = await member("maintainer");
    const record = findService(context.deps.db, "shop", "dev");
    if (record === undefined) {
      throw new Error("No box");
    }
    saveServiceSpec(
      context.deps.db,
      "shop",
      "dev",
      {
        ...record.spec,
        mounts: [
          ...record.spec.mounts,
          { type: "bind", hostPath: "/srv/shared", mountPath: "/shared", acknowledgeRisk: true },
        ],
      },
      new Date(context.deps.now()),
    );
    // Reading what is saved, and trying the credential from the panel, are not done in the box.
    const harmless = ["GET ", "POST /test"];
    const all = [...WORK, PUSH, ...SETTINGS];
    expect(await refusedTo(maintainer, all)).toEqual(
      namesOf(all).filter((request) => !harmless.includes(request)),
    );
    expect(await refusedTo(api, all)).toEqual([]);
  });
});
