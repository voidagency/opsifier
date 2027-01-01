import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type ActionPage,
  parseEnvText,
  type StudioAppDetail,
  type StudioGithubKey,
  type StudioGithubKeyCheck,
  type StudioLook,
  type StudioSync,
} from "@opsifier/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { apiErrorOf } from "../../testing/harness";
import { findService, saveServiceSpec } from "../services/repo";
import { basicAuthorization } from "./git-hosts";
import { listLinkedApps } from "./repo";
import {
  addKey,
  addProject,
  agent,
  api,
  bed,
  elsewhere,
  gitAlone,
  hasTools,
  KEYS,
  kept,
  onDisk,
  PANEL,
  ROBOT,
  run,
  settle,
  useGitBed,
} from "./testing";
import { VERSION_MARKER } from "./version-script";

/**
 * A project whose repository is on a Git host of one's own, with a real git at each end: the panel's
 * relay stands between them as it does on a server.
 */

let root: string;
let host: string;

useGitBed();
beforeEach(() => {
  ({ root, host } = bed);
});

/** Git in the project's folder, as its agent runs it. */
const inFolder = async (...args: string[]) =>
  run("git", ["-C", onDisk("/projects/site"), ...args], await agent());

async function change(file: string, text: string | Buffer, subject: string): Promise<void> {
  writeFileSync(join(onDisk("/projects/site"), file), text);
  await inFolder("add", "-A");
  expect((await inFolder("commit", "-q", "-m", subject)).code).toBe(0);
}

describe.skipIf(!hasTools)("a project on a Git host of one's own", () => {
  it("is copied with the Studio's key, on a branch of its own, and holds nothing of the key", async () => {
    await addKey();
    const added = await addProject();

    expect(added.status).toBe(201);
    // The host gave the address it goes by, and the panel keeps that one.
    expect(added.body).toMatchObject({
      project: "studio-site",
      agentMode: "own",
      repository: {
        host,
        label: `${host}/team/site.git`,
        url: `https://${host}/team/site`,
        pushesTo: "studio/site",
        madeFrom: "main",
        mergeUrl: null,
      },
    });
    expect((await inFolder("branch", "--show-current")).out.trim()).toBe("studio/site");
    expect(readFileSync(join(onDisk("/projects/site"), ".git/HEAD"), "utf8")).toBe(
      "ref: refs/heads/studio/site\n",
    );
    expect(readFileSync(join(onDisk("/projects/site"), "index.html"), "utf8")).toContain("One");
    const settings = readFileSync(join(onDisk("/projects/site"), ".git/config"), "utf8");
    expect(settings).not.toMatch(/credential|robot|glpat/);
    expect(JSON.stringify(await agent())).not.toContain(ROBOT.token);
    // Nothing is made at the host before there is a change to keep there.
    expect(kept("for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
  }, 30_000);

  it("sends its branch through the panel, a large change included, and gets others' from it", async () => {
    await addKey();
    await addProject();
    await change("index.html", "<h1>Two</h1>\n", "Change the title");
    bed.asked = [];

    const first = await inFolder("push");

    expect(first.err).toContain("new branch");
    expect(first.code).toBe(0);
    expect(kept("log", "--format=%s", "studio/site")).toBe("Change the title\nFirst");
    expect(kept("log", "--format=%s", "main")).toBe("First");
    expect(new Set(bed.asked.map(({ authorization }) => authorization))).toEqual(
      new Set([basicAuthorization(ROBOT)]),
    );

    // Past a megabyte, git asks first whether it may push, then sends as it goes.
    await change(
      "photo.bin",
      Buffer.from(Array.from({ length: 3_000_000 }, (_, i) => (i * 7919) % 251)),
      "Photo",
    );
    await change("noise.bin", Buffer.from(crypto.getRandomValues(new Uint8Array(65_536))), "Noise");
    for (let part = 0; part < 30; part += 1) {
      writeFileSync(
        join(onDisk("/projects/site"), `part-${part}.bin`),
        Buffer.from(crypto.getRandomValues(new Uint8Array(65_536))),
      );
    }
    await change("last.txt", "last\n", "Parts");
    const large = await inFolder("push");
    expect(large.code, large.err).toBe(0);
    expect(kept("rev-parse", "studio/site")).toBe((await inFolder("rev-parse", "HEAD")).out.trim());

    spawnSync(
      "git",
      ["-C", join(root, "seed"), "pull", "-q", join(root, "host/team/site.git"), "studio/site"],
      {
        env: gitAlone,
      },
    );
    elsewhere("From a colleague", { "colleague.txt": "hello\n" }, "studio/site");
    const pulled = await inFolder("pull", "--rebase", "--autostash");
    expect(pulled.code, pulled.err).toBe(0);
    expect(existsSync(join(onDisk("/projects/site"), "colleague.txt"))).toBe(true);

    await settle();
    const { items } = (await api<ActionPage>("/actions?limit=100")).body;
    expect(items.filter(({ type }) => type === "studio.push").map(({ title }) => title)).toEqual([
      `Push from the Studio to ${host}/team/site.git, on studio/site`,
      `Push from the Studio to ${host}/team/site.git, on studio/site`,
    ]);
  }, 60_000);

  it("moves no other branch, whatever its agent asks for, and git says why", async () => {
    await addKey();
    await addProject();
    await change("index.html", "<h1>Two</h1>\n", "Change the title");
    expect((await inFolder("push")).code).toBe(0);
    const before = kept("for-each-ref", "--format=%(refname) %(objectname)");
    await change("index.html", "<h1>Three</h1>\n", "Once more");
    bed.asked = [];

    const main = await inFolder("push", "origin", "HEAD:main");
    expect(main.code).not.toBe(0);
    expect(main.err).toMatch(/\[remote rejected\] HEAD -> main \(the Studio pushes to studio\/site only\)/);
    expect(main.err).toMatch(
      /remote: The Studio sends this project's changes to the branch studio\/site only/,
    );
    for (const args of [
      ["--force", "origin", "HEAD:main"],
      ["origin", "HEAD:refs/heads/studio/site", "HEAD:refs/heads/main"],
      ["origin", "HEAD:refs/tags/v1"],
      ["origin", ":studio/site"],
      ["origin", ":main"],
      ["--mirror", "origin"],
      ["-o", "merge_request.create", "origin", "HEAD:studio/site"],
    ]) {
      const { code, err } = await inFolder("push", ...args);
      expect(code, `${args.join(" ")}: ${err}`).not.toBe(0);
      expect(err, args.join(" ")).toMatch(
        /the Studio pushes to studio\/site only|no push option|studio\/site \(the Studio deletes no branch\)/,
      );
    }
    // A large one is heard to its end: git reads why, rather than a connection that broke.
    for (let part = 0; part < 30; part += 1) {
      writeFileSync(
        join(onDisk("/projects/site"), `part-${part}.bin`),
        Buffer.from(crypto.getRandomValues(new Uint8Array(65_536))),
      );
    }
    await change("last.txt", "last\n", "Parts");
    expect((await inFolder("push", "origin", "HEAD:main")).err).toContain(
      "the Studio pushes to studio/site only",
    );

    expect(kept("for-each-ref", "--format=%(refname) %(objectname)")).toBe(before);
    // The host was asked what it has, and once whether a large push may come; it was sent none.
    expect(
      bed.asked.filter(({ method, path }) => method === "POST" && path.includes("receive-pack")).length,
    ).toBeLessThanOrEqual(1);

    // And its own goes on.
    expect((await inFolder("push")).code).toBe(0);
    expect(kept("rev-parse", "studio/site")).toBe((await inFolder("rev-parse", "HEAD")).out.trim());
  }, 60_000);

  it("is up to date before its branch is at the host, then follows it there", async () => {
    await addKey();
    await addProject();
    const sync = async () =>
      (await api<StudioSync>("/projects/studio-site/services/preview/studio/sync?force=true", "POST")).body;

    expect(await sync()).toMatchObject({ state: "current", branch: "studio/site", behind: 0, ahead: 0 });
    await change("index.html", "<h1>Two</h1>\n", "Change the title");
    expect(await sync()).toMatchObject({ state: "ahead", branch: "studio/site", ahead: 1 });
    expect((await inFolder("push")).code).toBe(0);
    expect(await sync()).toMatchObject({ state: "current", ahead: 0 });

    spawnSync(
      "git",
      ["-C", join(root, "seed"), "pull", "-q", join(root, "host/team/site.git"), "studio/site"],
      {
        env: gitAlone,
      },
    );
    elsewhere("From a colleague", { "colleague.txt": "hello\n" }, "studio/site");
    expect(await sync()).toMatchObject({ state: "updated", pulled: 1 });
    expect(existsSync(join(onDisk("/projects/site"), "colleague.txt"))).toBe(true);
  }, 60_000);

  it("can work on the repository's own branch, when it is told to", async () => {
    await addKey();
    const added = await addProject({ pushTo: null });
    expect(added.body.repository).toMatchObject({ pushesTo: null, madeFrom: null, mergeUrl: null });
    await change("index.html", "<h1>Two</h1>\n", "Change the title");

    expect((await inFolder("push")).code).toBe(0);
    expect(kept("log", "--format=%s", "main")).toBe("Change the title\nFirst");
  }, 30_000);

  it("is given no branch of its own that is the one it starts from, named or not", async () => {
    await addKey();
    for (const body of [{ branch: "main", pushTo: "main" }, { pushTo: "main" }]) {
      const refused = await addProject(body);
      expect(refused.status).toBe(400);
      expect(apiErrorOf(refused)).toMatchObject({
        code: "studio_branch_not_its_own",
        fields: { pushTo: "Another name than the branch it is made from" },
      });
    }
    expect(existsSync(onDisk("/projects/site"))).toBe(false);
    elsewhere("The next version", {}, "next");
    const added = await addProject({ branch: "next", pushTo: "main" });
    expect(added.body.repository).toMatchObject({ pushesTo: "main", madeFrom: "next" });
  }, 30_000);

  it("goes on with the branch somebody pushed under its name", async () => {
    elsewhere("Begun by a colleague", { "begun.txt": "hello\n" }, "ticket-12");
    spawnSync("git", ["-C", join(root, "seed"), "reset", "-q", "--hard", "HEAD~1"], { env: gitAlone });
    await addKey();
    const added = await addProject({ pushTo: "ticket-12" });

    expect(added.body.repository).toMatchObject({ pushesTo: "ticket-12", madeFrom: "main" });
    expect(existsSync(join(onDisk("/projects/site"), "begun.txt"))).toBe(true);
    await change("more.txt", "more\n", "And more");
    expect((await inFolder("push")).code).toBe(0);
    expect(kept("log", "--format=%s", "ticket-12")).toBe("And more\nBegun by a colleague\nFirst");
  }, 30_000);

  it("is one of several on its repository, each with its name and its branch", async () => {
    await addKey();
    await addProject();
    const again = await addProject();
    expect(again.status).toBe(409);
    expect(apiErrorOf(again).code).toBe("studio_project_exists");

    const second = await addProject({ name: "site-form" });
    expect(second.status).toBe(201);
    expect(second.body).toMatchObject({
      project: "studio-site-form",
      workspaceDir: "/projects/site-form",
      repository: { pushesTo: "studio/site-form" },
    });
  }, 30_000);

  it("is refused before anything is copied when the panel cannot read it, or send it changes", async () => {
    const codeOf = async (body: Record<string, unknown> = {}) => {
      const refused = await addProject(body);
      expect(refused.status).toBe(422);
      return apiErrorOf(refused);
    };
    expect((await codeOf()).message).toContain("add a key for it in the Studio's settings");

    bed.rules.readable = true;
    const readOnly = await codeOf();
    expect(readOnly.code).toBe("studio_repository_read_only");
    expect(readOnly.message).toContain("add a key for it in the Studio's settings, that writes");

    bed.rules = { readable: false, writable: false };
    const { body: key } = await addKey();
    const mayNot = await codeOf();
    expect(mayNot.code).toBe("studio_repository_read_only");
    expect(mayNot.message).toContain(`The Studio's key for ${host}/team reads ${host}/team/site.git`);

    await api(`${KEYS}/${key.id}`, "PUT", { token: "glpat-another-one-that-ended" });
    expect((await codeOf()).message).toContain(`refused the Studio's key for ${host}/team`);
    expect((await codeOf({ repository: "https://nowhere.example.com/team/site" })).message).toContain(
      "nowhere.example.com",
    );
    expect(existsSync(onDisk("/projects/site"))).toBe(false);
  }, 30_000);

  it("runs nothing that its agent left in a folder that is added again, and puts it on no other branch", async () => {
    await addKey();
    await addProject();
    const folder = onDisk("/projects/site");
    const marker = join(root, "ran");
    const program = join(folder, "program.sh");
    writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
    mkdirSync(join(root, "hooks"));
    for (const hook of ["post-checkout", "reference-transaction"]) {
      symlinkSync(program, join(root, "hooks", hook));
    }
    for (const [name, value] of [
      ["core.fsmonitor", program],
      ["core.hooksPath", join(root, "hooks")],
      // What git misses of a repository, it asks of the one that is said to have promised it.
      ["core.repositoryformatversion", "1"],
      ["extensions.partialClone", "elsewhere"],
      ["remote.elsewhere.url", folder],
      ["remote.elsewhere.promisor", "true"],
      ["remote.elsewhere.uploadpack", program],
    ] as const) {
      expect((await inFolder("config", name, value)).code).toBe(0);
    }
    rmSync(join(folder, ".git/objects"), { recursive: true });
    mkdirSync(join(folder, ".git/objects/pack"), { recursive: true });
    writeFileSync(join(folder, "index.html"), "<h1>Not kept yet</h1>\n");
    await api("/projects/studio-site/services/preview/studio", "DELETE");
    rmSync(marker, { force: true });

    const refused = await addProject({ pushTo: "studio/again" });
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused)).toMatchObject({
      code: "studio_folder_on_branch",
      message: expect.stringContaining("on the branch studio/site, and this project's changes are to go to"),
      fields: { name: expect.stringContaining("or name studio/site as its own branch") },
      params: { branch: "studio/site" },
    });
    const added = await addProject();

    expect(added.status).toBe(201);
    expect(added.body.repository).toMatchObject({ pushesTo: "studio/site", madeFrom: "main" });
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(join(folder, ".git/HEAD"), "utf8")).toBe("ref: refs/heads/studio/site\n");
    expect(readFileSync(join(folder, "index.html"), "utf8")).toContain("Not kept yet");
  }, 30_000);

  it("says what to do with a folder on the repository's own branch, and doing it works", async () => {
    await addKey();
    expect((await addProject({ branch: "main", pushTo: null })).status).toBe(201);
    await api("/projects/studio-site/services/preview/studio", "DELETE");

    const refused = await addProject({ branch: "main", pushTo: "studio/site" });
    expect(apiErrorOf(refused)).toMatchObject({
      code: "studio_folder_on_branch",
      fields: { name: expect.stringContaining("or have it work on main directly") },
      params: { branch: "main", problem: "direct" },
    });
    expect((await addProject({ branch: "main", name: "other", pushTo: "studio/site" })).status).toBe(201);
    // Left out, it starts from the same one.
    expect(apiErrorOf(await addProject())).toMatchObject({ params: { branch: "main", problem: "direct" } });
    expect((await addProject({ branch: "main", pushTo: null })).status).toBe(201);
  }, 30_000);

  it("works straight on a branch in a folder that is on it only, and says what the folder has otherwise", async () => {
    await addKey();
    elsewhere("The next version", { "next.txt": "next\n" }, "next");
    const straight = (branch?: string) =>
      addProject({ pushTo: null, ...(branch === undefined ? {} : { branch }) });
    /** Takes out of the Studio what was just added to it. */
    const out = async ({ status, body }: Awaited<ReturnType<typeof addProject>>) => {
      expect(status).toBe(201);
      await api(`/projects/${body.project}/services/preview/studio`, "DELETE");
    };
    await out(await straight("main"));

    expect(apiErrorOf(await straight("next"))).toMatchObject({
      code: "studio_folder_on_branch",
      message: expect.stringContaining("on the branch main, and this project's changes are to go to next"),
      fields: { name: expect.stringContaining("or have it work on main directly") },
      params: { branch: "main", problem: "direct" },
    });
    // Whoever names no branch goes on from where it stopped.
    await out(await straight());
    expect(readFileSync(join(onDisk("/projects/site"), ".git/HEAD"), "utf8")).toBe("ref: refs/heads/main\n");

    // For as long as an earlier version is shown, it is on no branch, and its folder says where it goes back to.
    expect((await inFolder("checkout", "-q", "--detach")).code).toBe(0);
    const marker = join(onDisk("/projects/site"), ".git", VERSION_MARKER);
    for (const written of ["", '{"branch":"next"}', "null", "[".repeat(4000)]) {
      writeFileSync(marker, written);
      expect(apiErrorOf(await straight("main")), written.slice(0, 20)).toMatchObject({
        code: "studio_folder_on_branch",
        params: { problem: "other" },
      });
    }
    writeFileSync(marker, '{"branch":"main"}');
    await out(await straight("main"));

    // One that an earlier project had for its own is to be named as such.
    await out(await addProject({ branch: "main", name: "other" }));
    expect(apiErrorOf(await addProject({ branch: "main", name: "other", pushTo: null }))).toMatchObject({
      code: "studio_folder_on_branch",
      fields: { name: expect.stringContaining("or name studio/other as its own branch") },
      params: { branch: "studio/other" },
    });
  }, 60_000);

  it("leaves nothing in the way of the next try when it is refused, and keeps a folder that was there", async () => {
    await addKey();
    elsewhere("The next version", { "apps/web/package.json": "{}\n" }, "next");
    const setup = {
      directory: "apps/web",
      node: "24",
      install: null,
      command: "yarn dev",
      port: 3000,
      host: null,
    };
    const folder = onDisk("/projects/site");

    expect(apiErrorOf(await addProject({ branch: "main", setup })).code).toBe("studio_setup_folder_missing");
    expect(existsSync(folder)).toBe(false);
    expect((await addProject({ branch: "next", setup })).body.repository).toMatchObject({ madeFrom: "next" });

    await api("/projects/studio-site/services/preview/studio", "DELETE");
    writeFileSync(join(folder, "apps/web/work.txt"), "Not sent yet\n");
    const elsewhereIn = { ...setup, directory: "apps/none" };
    expect(apiErrorOf(await addProject({ branch: "next", setup: elsewhereIn })).code).toBe(
      "studio_setup_folder_missing",
    );
    expect(readFileSync(join(folder, "apps/web/work.txt"), "utf8")).toBe("Not sent yet\n");
  }, 40_000);

  it("names no branch that a project could not have, when the folder is on one", async () => {
    await addKey();
    await addProject();
    await api("/projects/studio-site/services/preview/studio", "DELETE");
    const head = join(onDisk("/projects/site"), ".git/HEAD");
    for (const written of ["1".repeat(40), "ref: refs/heads/fix/#12", "ref: refs/heads/a\u0000b"]) {
      writeFileSync(head, `${written}\n`);
      expect(apiErrorOf(await addProject()), written).toMatchObject({
        code: "studio_folder_on_branch",
        fields: {
          name: expect.stringMatching(/Give the project another name and it gets a folder of its own\.$/),
        },
        params: { problem: "other" },
      });
    }
  }, 30_000);

  it("does not say that its branch was made from another than it was", async () => {
    await addKey();
    elsewhere("The next version", { "next.txt": "of next\n" }, "next");
    elsewhere("Something else on main", { "next.txt": "of main\n" });
    await addProject({ branch: "main" });
    await api("/projects/studio-site/services/preview/studio", "DELETE");

    expect(apiErrorOf(await addProject({ branch: "next" }))).toMatchObject({
      code: "studio_folder_made_from",
      fields: { name: expect.stringContaining("whose branch studio/site was made from main") },
      params: { branch: "main" },
    });
    for (const body of [{ branch: "main" }, {}]) {
      const added = await addProject(body);
      expect(added.body.repository).toMatchObject({ pushesTo: "studio/site", madeFrom: "main" });
      await api(`/projects/${added.body.project}/services/preview/studio`, "DELETE");
    }
    const next = await addProject({ branch: "next", name: "next" });
    expect(next.body.repository).toMatchObject({ pushesTo: "studio/next", madeFrom: "next" });
    expect(readFileSync(join(onDisk("/projects/next"), "next.txt"), "utf8")).toBe("of next\n");

    // What the folder says of it is for its agent to write: anything but the name of a branch is left aside.
    await inFolder("config", "opsifier.madeFrom", "main; git push");
    expect((await addProject({ branch: "main" })).body.repository).toMatchObject({ madeFrom: "main" });
  }, 40_000);

  it("can be given another branch when the first one could not be made", async () => {
    await addKey();
    // Git keeps a branch as a file: one called `studio` leaves no room for `studio/site`.
    elsewhere("Work of the studio", {}, "studio");
    kept("symbolic-ref", "HEAD", "refs/heads/studio");

    expect(apiErrorOf(await addProject())).toMatchObject({
      code: "studio_branch_refused",
      fields: { pushTo: expect.stringContaining("The branch studio/site could not be made") },
    });
    expect(existsSync(onDisk("/projects/site"))).toBe(false);
    const added = await addProject({ pushTo: "changes" });
    expect(added.body.repository).toMatchObject({ pushesTo: "changes", madeFrom: "studio" });
  }, 30_000);

  it("takes the git folder of another project, behind a link, for none of its own", async () => {
    await addKey();
    await addProject();
    expect((await addProject({ name: "other" })).status).toBe(201);
    const head = () => readFileSync(join(onDisk("/projects/other"), ".git/HEAD"), "utf8");
    const folder = onDisk("/projects/site");
    renameSync(join(folder, ".git"), join(folder, ".git-before"));
    // In its own container it leads nowhere. Where the panel looks at folders, every project is there.
    symlinkSync("../other/.git", join(folder, ".git"));
    await api("/projects/studio-site/services/preview/studio", "DELETE");

    for (const pushTo of ["studio/other", "studio/again"]) {
      expect(apiErrorOf(await addProject({ pushTo })).code).toBe("studio_project_exists");
    }
    expect(head()).toBe("ref: refs/heads/studio/other\n");
  }, 30_000);

  it("opens its own repository again when it is given another agent server, whatever its folder says", async () => {
    await addKey("");
    await addProject();
    const row = () => listLinkedApps(bed.context.deps.db)[0];
    await inFolder("remote", "set-url", "origin", `https://${host}/other/plans.git`);
    await api("/projects/studio-site/services/agent", "DELETE", { confirm: "agent" });
    await settle();
    const before = row();
    const give = () => api("/projects/studio-site/services/preview/studio/isolate", "POST");

    const refused = await give();
    expect(refused.status).toBe(409);
    const command = `git -C /projects/site remote set-url origin https://${host}/team/site.git`;
    expect(apiErrorOf(refused)).toMatchObject({ code: "studio_repository_changed", params: { command } });
    expect(row()).toEqual(before);

    const folder = onDisk("/projects/site");
    spawnSync("git", command.split(" ").slice(1).with(1, folder), { env: gitAlone });
    expect((await give()).status).toBe(200);
    expect(row()).toMatchObject({ gitHost: host, repository: before?.repository, pushesTo: "studio/site" });
    expect((await inFolder("ls-remote", "origin")).code).toBe(0);
    const { body } = await api<ActionPage>("/actions?limit=20");
    expect(body.items.map(({ title }) => title)).toContain(
      `Give studio-site/preview an agent server of its own, in studio-site, for ${host}/team/site.git`,
    );
  }, 30_000);
});

describe.skipIf(!hasTools)("a project given another agent server", () => {
  it.each([
    ["without `.git`, as its page is", () => `https://${host}/team/site`],
    ["with a slash at its end, in capitals", () => `https://${host}/Team/Site/`],
    ["over SSH", () => `git@${host.replace(/:\d+$/, "")}:team/site.git`],
  ])(
    "gets it when its folder names its own repository %s",
    async (_, address) => {
      await addKey("");
      await addProject();
      spawnSync("git", ["-C", onDisk("/projects/site"), "remote", "set-url", "origin", address()], {
        env: gitAlone,
      });
      await api("/projects/studio-site/services/agent", "DELETE", { confirm: "agent" });
      await settle();

      expect((await api("/projects/studio-site/services/preview/studio/isolate", "POST")).status).toBe(200);
    },
    30_000,
  );
});

/** A repository of several sites, whose packages are asked for once, at its root. */
const SITES = {
  "package.json": JSON.stringify({
    private: true,
    workspaces: ["apps/*", "packages/*"],
    packageManager: "yarn@1.22.22",
    engines: { node: ">=22.12" },
    devDependencies: { next: "16.5.2" },
  }),
  "yarn.lock": "# yarn lockfile v1\n",
  "apps/site/package.json": JSON.stringify({ name: "@team/site", scripts: { dev: "node server-dev.js" } }),
  "apps/site/next.config.js": "module.exports = {};\n",
  "apps/starter/package.json": JSON.stringify({ scripts: { dev: "next dev -p 3001" } }),
  "packages/ui/package.json": JSON.stringify({ scripts: { dev: "tsc --watch" } }),
};
const SITE = {
  directory: "apps/site",
  node: "24",
  install: null,
  command: "yarn dev",
  port: 3000,
  host: null,
};

describe.skipIf(!hasTools)("a project that is not one of Vite's, at the root of its repository", () => {
  const look = (body: Record<string, unknown> = {}) =>
    api<StudioLook>("/studio/projects/look", "POST", { repository: `https://${host}/team/site`, ...body });
  const setup = (body: Record<string, unknown>) =>
    api<StudioAppDetail>("/projects/studio-site/services/preview/studio/setup", "PUT", {
      setup: { ...SITE, ...body },
    });
  const preview = async () => {
    const [{ body: environment }, { body: source }, { body: resources }] = await Promise.all([
      api<{ env: string }>("/projects/studio-site/services/preview/environment/reveal", "POST", {}),
      api<{ source: { dockerfile: string } }>("/projects/studio-site/services/preview/source"),
      api<{ memoryLimit: number }>("/projects/studio-site/services/preview/resources"),
    ]);
    return { env: environment.env.trim().split("\n"), dockerfile: source.source.dockerfile, resources };
  };

  it("is looked at before it is added: what its preview can run, and nothing is kept of the look", async () => {
    await addKey();
    elsewhere("Sites", SITES);
    symlinkSync("/etc/hosts", join(root, "seed/apps/hosts"));
    mkdirSync(join(root, "seed/apps/link"));
    symlinkSync("/etc/hosts", join(root, "seed/apps/link/package.json"));
    elsewhere("Links that lead out of the repository");

    const found = await look();

    expect(found.status).toBe(200);
    expect(found.body).toEqual({
      repository: { host, label: `${host}/team/site.git`, url: `https://${host}/team/site` },
      branch: "main",
      places: [],
      name: "site",
      servers: [
        { directory: "apps/site", packageName: "@team/site", framework: "Next.js", setup: SITE },
        {
          directory: "apps/starter",
          packageName: null,
          framework: "Next.js",
          setup: { ...SITE, directory: "apps/starter", port: 3001 },
        },
      ],
    });
    expect(readdirSync(join(root, "projects"))).toEqual([]);
    expect(readdirSync(join(root, "tmp"))).toEqual([]);

    elsewhere("Vite again", { "package.json": '{"devDependencies":{"vite":"8.3.7"}}\n' }, "vite");
    const vite = await look({ branch: "vite" });
    expect(vite.body).toMatchObject({ branch: "vite" });
    expect(apiErrorOf(await look({ branch: "nowhere" })).code).toBe("studio_branch_missing");
    expect(readdirSync(join(root, "tmp"))).toEqual([]);
  }, 30_000);

  it("is added with what it is told to run, and with the variables of the project", async () => {
    await addKey();
    elsewhere("Sites", SITES);

    const added = await addProject({
      setup: { ...SITE, node: "26", host: "www.example.com" },
      env: "API_URL=https://api.example.com\nOPSIFIER_STUDIO_PORT=1\n",
    });

    expect(added.status).toBe(201);
    expect(added.body.setup).toEqual({ ...SITE, node: "26", host: "www.example.com" });
    const made = await preview();
    expect(made.env).toEqual([
      `OPSIFIER_STUDIO_INSPECTOR_URL=${PANEL}/studio-inspector.js`,
      "OPSIFIER_STUDIO_DIRECTORY=apps/site",
      "OPSIFIER_STUDIO_COMMAND=yarn dev",
      "OPSIFIER_STUDIO_PORT=3000",
      "OPSIFIER_STUDIO_HOST=www.example.com",
      "API_URL=https://api.example.com",
    ]);
    expect(made.dockerfile).toContain("\nFROM node:26-bookworm-slim\n");
    expect(made.resources.memoryLimit).toBe(4096);
    expect((await inFolder("status", "--porcelain")).out).toBe("");
  }, 30_000);

  it("is not guessed between several, and is taken when there is only one", async () => {
    await addKey();
    elsewhere("Sites", SITES);
    const several = await addProject();
    expect(several.status).toBe(422);
    expect(apiErrorOf(several)).toMatchObject({
      code: "studio_setup_needed",
      message: expect.stringContaining("Next.js in apps/site, Next.js in apps/starter"),
    });
    expect(apiErrorOf(await addProject({ setup: null })).code).toBe("studio_project_unsupported");
    const missing = await addProject({ setup: { ...SITE, directory: "apps/other" } });
    expect(missing.status).toBe(422);
    expect(apiErrorOf(missing)).toMatchObject({
      code: "studio_setup_folder_missing",
      fields: { "setup.directory": expect.stringContaining("no folder apps/other") },
    });
    expect((await api("/projects/studio-site")).status).toBe(404);

    // The folder those copies left is on the project's own branch: another name starts from the host.
    spawnSync("git", ["-C", join(root, "seed"), "rm", "-rq", "apps/starter"], { env: gitAlone });
    elsewhere("Only one");
    const one = await addProject({ name: "one" });
    expect(one.status).toBe(201);
    expect(one.body.setup).toEqual(SITE);
  }, 40_000);

  it("is found among many packages", async () => {
    await addKey();
    const beside = ["CHANGELOG.md", "README.md", "jest.config.js", "tsconfig.build.json", "tsup.config.ts"];
    elsewhere(
      "A workspace",
      Object.fromEntries([
        ...Object.entries(SITES),
        ...Array.from({ length: 40 }, (_, at) => `packages/component-library-${at}`).flatMap((folder) => [
          [
            `${folder}/package.json`,
            JSON.stringify({
              name: `@team/${folder}`,
              scripts: {
                dev: `tsup src/index.ts --format esm,cjs --dts --watch ${"--external react ".repeat(20)}`,
              },
            }),
          ],
          ...beside.map((name) => [`${folder}/${name}`, "\n"]),
        ]),
      ]),
    );
    const { status, body } = await look();
    expect(status).toBe(200);
    expect(body.servers[0]?.directory).toBe("apps/site");
  }, 30_000);

  it("is looked for in a folder that was there already, from what was committed in it", async () => {
    await addKey();
    elsewhere("Sites", { ...SITES, "apps/starter/package.json": "{}" });
    await addProject({ setup: SITE });
    // Too large for what it says it is: it is not read.
    const large = join(onDisk("/projects/site"), "apps/large");
    mkdirSync(large);
    writeFileSync(
      join(large, "package.json"),
      JSON.stringify({ scripts: { dev: "next dev" }, dependencies: { next: "1" }, x: "x".repeat(1_000_000) }),
    );
    await inFolder("add", "-A");
    expect((await inFolder("commit", "-q", "-m", "Large")).code).toBe(0);
    await inFolder("gc", "--quiet");
    expect(existsSync(join(onDisk("/projects/site"), ".git/packed-refs"))).toBe(true);
    await api("/projects/studio-site/services/preview/studio", "DELETE");

    const again = await addProject();
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.setup).toEqual(SITE);
  }, 30_000);

  it("is changed only with an agent server of its own, and says which way it lacks one", async () => {
    await addKey();
    elsewhere("Sites", SITES);
    await addProject({ setup: SITE });
    const { body: settings } = await api<Record<string, unknown>>("/settings/studio");
    await api("/settings/studio", "PUT", { ...settings, agentPerProject: false });
    expect(apiErrorOf(await setup({ port: 3001 })).code).toBe("studio_agent_per_project_off");

    await api("/settings/studio", "PUT", settings);
    await api("/projects/studio-site/services/agent", "DELETE", { confirm: "agent" });
    await settle();
    expect(apiErrorOf(await setup({ port: 3001 })).code).toBe("studio_project_agent_missing");
  }, 30_000);

  it("is stopped before the next one starts, by a project that ran the Studio's own Vite too", async () => {
    await addKey();
    await addProject();
    const { db } = bed.context.deps;
    const spec = () => {
      const found = findService(db, "studio-site", "preview");
      if (found === undefined) {
        throw new Error("It has no preview");
      }
      return found.spec;
    };
    const root = { directory: "", command: "npm run start:dev" };
    expect(spec().deploy.zeroDowntime).toBe(true);
    expect((await setup(root)).status).toBe(200);
    expect(spec().deploy.zeroDowntime).toBe(false);

    // What somebody chose since then is theirs.
    const chosen = { ...spec(), deploy: { ...spec().deploy, zeroDowntime: true } };
    saveServiceSpec(db, "studio-site", "preview", chosen, new Date());
    expect((await setup({ ...root, port: 3005 })).status).toBe(200);
    expect(spec().deploy.zeroDowntime).toBe(true);
  }, 30_000);

  it("runs something else when it is told to, with the project's own variables as they were", async () => {
    await addKey();
    elsewhere("Sites", SITES);
    await addProject({ setup: SITE, env: "API_URL=https://api.example.com" });

    const changed = await setup({
      directory: "apps/starter",
      node: "22",
      install: '"tools/install" --quiet "all"',
      port: 3001,
    });

    expect(changed.status).toBe(200);
    expect(changed.body.setup).toMatchObject({ directory: "apps/starter", node: "22", port: 3001 });
    await settle();
    const made = await preview();
    expect(made.env).toEqual([
      `OPSIFIER_STUDIO_INSPECTOR_URL=${PANEL}/studio-inspector.js`,
      "OPSIFIER_STUDIO_DIRECTORY=apps/starter",
      'OPSIFIER_STUDIO_INSTALL=""tools/install" --quiet "all""',
      "OPSIFIER_STUDIO_COMMAND=yarn dev",
      "OPSIFIER_STUDIO_PORT=3001",
      "API_URL=https://api.example.com",
    ]);
    expect(made.dockerfile).toContain("\nFROM node:22-bookworm-slim\n");
    // The quotes around it are there for its own to come through.
    expect(parseEnvText(made.env.join("\n"))).toContainEqual({
      key: "OPSIFIER_STUDIO_INSTALL",
      value: '"tools/install" --quiet "all"',
    });

    const missing = await setup({ directory: "apps/nowhere" });
    expect(missing.status).toBe(422);
    expect(apiErrorOf(missing).code).toBe("studio_setup_folder_missing");
    for (const refused of [{ directory: "../other" }, { command: "yarn dev\nrm x" }, { port: 80 }]) {
      expect((await setup(refused)).status).toBe(400);
    }

    // One changed by hand is left to whoever changed it, but for what only its variables say.
    await api("/projects/studio-site/services/preview/source", "PUT", {
      type: "dockerfile",
      dockerfile: `${made.dockerfile}# Mine\n`,
    });
    expect(apiErrorOf(await setup({ node: "26" })).code).toBe("studio_dockerfile_changed");
    expect((await setup({ node: "22", port: 3002 })).status).toBe(200);
    expect((await preview()).dockerfile).toContain("# Mine");
    await settle();

    await api("/projects/studio-site/services/preview/studio/pause", "POST");
    expect(apiErrorOf(await setup({ node: "22" })).code).toBe("studio_project_paused");
  }, 40_000);
});

describe.skipIf(!hasTools)("a key for a Git host of one's own", () => {
  const check = (id: string, repository?: string) =>
    api<StudioGithubKeyCheck>(
      `${KEYS}/${id}/check${repository === undefined ? "" : `?repository=${encodeURIComponent(repository)}`}`,
      "POST",
    );

  it("is tried on a repository, which its host answers for: what it reads, and what it may write", async () => {
    const { body: key } = await addKey("team", { expiresAt: "2027-06-30T00:00:00.000Z" });
    // Its host alone could say whether "team" is a repository or a group of them, and it has none by that name.
    const alone = await check(key.id);
    expect(alone.status).toBe(409);
    expect(apiErrorOf(alone).code).toBe("studio_key_repository_needed");
    expect((await check(key.id, "another/site")).status).toBe(400);

    const found = await check(key.id, "team/site");
    expect(found.body).toEqual({
      ok: true,
      login: null,
      expiresAt: "2027-06-30T00:00:00.000Z",
      repositories: null,
      message: null,
      repository: `${host}/team/site.git`,
      write: true,
    });
    bed.rules.writable = false;
    expect((await check(key.id, `https://${host}/team/site.git`)).body).toMatchObject({
      ok: true,
      write: false,
    });

    await api(`${KEYS}/${key.id}`, "PUT", { token: "glpat-another-one-that-ended" });
    expect((await check(key.id, "team/site")).body).toMatchObject({ ok: false, write: null });
    const { body: listed } = await api<{ keys: StudioGithubKey[] }>(KEYS);
    expect(listed.keys).toMatchObject([{ host, owner: "team", username: "robot", valid: false }]);
  }, 30_000);

  it("opens the repository it is for before one that opens them all", async () => {
    await addKey("", { token: "glpat-of-the-whole-server" });
    await addKey("team/site");
    expect((await addProject()).status).toBe(201);
    // Git itself asks once without a word of who it is, then the panel's helper answers for it.
    expect(new Set(bed.asked.flatMap(({ authorization }) => authorization ?? []))).toEqual(
      new Set([basicAuthorization(ROBOT)]),
    );
  }, 30_000);
});
