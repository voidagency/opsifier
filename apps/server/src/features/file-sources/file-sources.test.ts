import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type ActionEntry,
  type BackupsDocument,
  type CreateDatabaseRequest,
  type FileSource,
  type FileSourceList,
  fileSourceStanding,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileSources } from "../../core/db/schema";
import type { PipedHelperOptions } from "../../core/docker";
import type { ToolRequest } from "../../core/tools";
import { FakeTools } from "../../core/tools";
import { call, signInMember, TEST_EMAIL, TEST_ORIGIN } from "../../testing/harness";
import { apiErrorOf, type DatabaseTestContext, PROJECT, setupDatabaseTests } from "../databases/testing";
import { transferFiles } from "./transfer";

/** What is left on the disk, once a test says so. */
const disk: { freeBytes: number | null } = vi.hoisted(() => ({ freeBytes: null }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    statfs: async (path: string) =>
      disk.freeBytes === null ? actual.statfs(path) : { bavail: disk.freeBytes, bsize: 1 },
  };
});

const appPath = `/projects/${PROJECT}/services/web`;
const BASE = `${appPath}/file-sources`;
const HOST = "old.example.com";
const HOST_KEY = `ssh-ed25519 ${Buffer.concat([
  Buffer.from([0, 0, 0, 11]),
  Buffer.from("ssh-ed25519"),
  Buffer.from([0, 0, 0, 32]),
  Buffer.alloc(32, 9),
]).toString("base64")}`;

const SETTINGS = {
  host: HOST,
  user: "deploy",
  sourceFolder: "/srv/site/files",
  volumeName: "data",
};

let suite: DatabaseTestContext;
let tools: FakeTools;

const volume = (...path: string[]): string =>
  join(suite.context.dataDir, "projects", PROJECT, "web", "volumes", "data", ...path);
const put = (path: string, text: string): void => {
  mkdirSync(dirname(volume(path)), { recursive: true });
  writeFileSync(volume(path), text);
};

/** What the two folders have, as rsync sums it up. */
interface Found {
  there?: number;
  created?: number;
  changed?: number;
  extra?: number;
  extraFolders?: number;
  bytes?: number;
  lines?: string[];
}

function rsyncSays({
  there = 10,
  created = 0,
  changed = 0,
  extra = 0,
  extraFolders = 0,
  bytes = 0,
  lines = [],
}: Found) {
  return [
    ...lines,
    ...Array.from({ length: extra }, (_, index) => `*deleting   0 gone/${index}.jpg`),
    ...Array.from({ length: extraFolders }, (_, index) => `*deleting   0 gone-${index}/`),
    "",
    `Number of files: ${there + 2} (reg: ${there}, dir: 2)`,
    `Number of created files: ${created}${created === 0 ? "" : ` (reg: ${created})`}`,
    `Number of deleted files: ${extra + extraFolders}${extra + extraFolders === 0 ? "" : ` (reg: ${extra}, dir: ${extraFolders})`}`,
    `Number of regular files transferred: ${created + changed}`,
    `Total file size: ${there * 1000} bytes`,
    `Total transferred file size: ${bytes} bytes`,
    "",
  ].join("\n");
}

/** What each run of rsync was sent, from first to last. */
const heard: string[] = [];

/** Answers each run of rsync in turn, the last one for good, and keeps what each was given. */
function answer(...runs: Array<Found & { exitCode?: number }>): PipedHelperOptions[] {
  const { docker } = suite.context;
  docker.pipedHelpers.length = 0;
  heard.length = 0;
  docker.pipedHelper = () => {
    const { exitCode = 0, ...found } = runs[Math.min(docker.pipedHelpers.length, runs.length) - 1] ?? {};
    return async (input) => {
      heard.push(input);
      return { output: "", errors: rsyncSays(found), exitCode };
    };
  };
  return docker.pipedHelpers;
}

/** The connection ends like this, and rsync, left with nobody to talk to, says no more than that. */
function connectionEnds(exitCode: number, said: string[], rsyncExit = 12): void {
  tools.handler = (request) => {
    if (request.command !== "ssh") {
      return undefined;
    }
    for (const line of said) {
      request.onLine?.(line);
    }
    request.stdout?.end();
    return { exitCode, tail: said };
  };
  suite.context.docker.pipedHelper = () => async () => ({
    output: "",
    errors: "rsync: connection unexpectedly closed (0 bytes received so far) [Receiver]\n",
    exitCode: rsyncExit,
  });
}

/** What the other server's rsync has to say since 3.2.3: it comes with the connection, not with the files. */
function otherServerSays(word: string, ...lines: string[]): void {
  tools.handler = (request) => {
    if (request.command !== "ssh") {
      return undefined;
    }
    for (const line of request.args.at(-1) === word ? lines : []) {
      request.onLine?.(line);
    }
    request.stdout?.end();
    return { exitCode: 0, tail: [] };
  };
}

const CLOSED = 'rsync: [sender] opendir "/srv/site/files/closed" failed: Permission denied (13)';

const sshCalls = (): ToolRequest[] => tools.calls.filter(({ command }) => command === "ssh");
const optionsOf = (helper: PipedHelperOptions | undefined): string[] => helper?.command.slice(4) ?? [];

/** An ssh that stays there and reads nothing, until it is told to leave. */
const silentServer = (request: ToolRequest) => {
  request.stdout?.end();
  return new Promise<never>((_resolve, reject) => {
    request.signal?.addEventListener("abort", () => reject(request.signal?.reason), { once: true });
  });
};

const list = async () => (await suite.api<FileSourceList>(BASE)).body;
const trustHost = () =>
  suite.api("/settings/known-hosts", "POST", { host: HOST, port: 22, publicKey: HOST_KEY });

async function added(settings: Record<string, unknown> = {}): Promise<FileSource> {
  const created = await suite.api<FileSource>(BASE, "POST", { ...SETTINGS, ...settings });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body;
}

const compare = (source: FileSource) => suite.run(`${BASE}/${source.id}/compare`);
const copy = (source: FileSource, choices: Record<string, unknown> = {}) =>
  suite.run(`${BASE}/${source.id}/copy`, "POST", { confirm: "data", ...choices });
const safetyBackups = async () =>
  (await suite.api<BackupsDocument>(`${appPath}/backups`)).body.backups.filter(
    ({ origin }) => origin === "safety",
  );

beforeEach(async () => {
  suite = await setupDatabaseTests();
  Object.assign(suite.context.deps.config, { helperImage: "opsifier:test" });
  const { tools: runner } = suite.context.deps;
  if (!(runner instanceof FakeTools)) {
    throw new Error("The tests run on simulated tools.");
  }
  tools = runner;
  const steps: Array<[string, string, unknown]> = [
    [`/projects/${PROJECT}/services`, "POST", { name: "web", type: "app" }],
    [`${appPath}/source`, "PUT", { type: "image", image: "nginx:1.29" }],
    [`${appPath}/storage/mounts`, "POST", { type: "volume", name: "data", mountPath: "/data" }],
  ];
  for (const [path, method, body] of steps) {
    const { status, body: said } = await suite.api(path, method, body);
    expect(status, `${path}: ${JSON.stringify(said)}`).toBeLessThan(300);
  }
  expect((await suite.run(`${appPath}/deploy`, "POST", {})).status).toBe("succeeded");
  // The simulated Docker makes no folder of its own, which the real one does.
  mkdirSync(volume(), { recursive: true });
  expect((await trustHost()).status).toBe(201);
});

afterEach(() => {
  disk.freeBytes = null;
  return suite.close();
});

describe("adding another server's folder", () => {
  it("gives the one line to put there, with a key that can only read that folder", async () => {
    const source = await added();

    expect(source).toMatchObject({
      ...SETTINGS,
      port: 22,
      folder: "",
      exclude: [],
      hostKnown: true,
      volumeMounted: true,
      lastComparison: null,
      lastCopy: null,
      createdBy: TEST_EMAIL,
    });
    expect(source.authorizedKey).toMatch(
      /^no-port-forwarding,.*,command="case .*cd '\/srv\/site\/files' && .*" ssh-ed25519 /,
    );
    expect(source.authorizedKey).toMatch(/ opsifier shop\/web$/);
    expect(source.keyFingerprint).toMatch(/^SHA256:/);
    expect((await list()).volumes).toEqual([{ name: "data", path: "/data" }]);
  });

  it("keeps the private half sealed, and shows it nowhere", async () => {
    const source = await added();
    const [row] = suite.context.deps.db.select().from(fileSources).all();

    expect(row?.sealedPrivateKey).not.toContain("PRIVATE KEY");
    expect(JSON.stringify([source, await list()])).not.toMatch(/sealed|PRIVATE KEY/i);
    expect(JSON.stringify(source)).not.toContain(row?.sealedPrivateKey);
  });

  it("makes a key for each, so that one can be taken away alone", async () => {
    const [first, second] = [await added(), await added({ sourceFolder: "/srv/other" })];

    expect(first.keyFingerprint).not.toBe(second.keyFingerprint);
    expect((await list()).items.map(({ id }) => id)).toEqual([first.id, second.id]);
  });

  it("can be prepared before the identity of the server is confirmed, and says so", async () => {
    expect((await added({ host: "new.example.com" })).hostKnown).toBe(false);
  });

  it.each([
    ["sourceFolder", "/"],
    ["sourceFolder", "srv/files"],
    ["sourceFolder", "/srv/../etc"],
    ["sourceFolder", "/srv/it's"],
    ["sourceFolder", '/srv/"files"'],
    ["sourceFolder", "/srv/back\\slash"],
    ["sourceFolder", "/srv/files\ncommand=x"],
    ["user", "-oProxyCommand=x"],
    ["user", "deploy@elsewhere"],
    ["host", "-oProxyCommand=x"],
    ["exclude", ["../up"]],
    ["exclude", ["css/*"]],
    ["exclude", [""]],
    ["folder", "../../etc"],
    ["volumeName", "missing"],
  ])("refuses %s %j", async (field, value) => {
    const refused = await suite.api(BASE, "POST", { ...SETTINGS, [field]: value });

    expect(refused.status).toBe(400);
    expect(Object.keys(apiErrorOf(refused).fields ?? {}).some((name) => name.startsWith(field))).toBe(true);
  });

  it("tidies the path it is given", async () => {
    expect(
      await added({ sourceFolder: " /srv//site/files/ ", exclude: ["css", "css", "a/b/"] }),
    ).toMatchObject({
      sourceFolder: "/srv/site/files",
      exclude: ["css", "a/b"],
    });
  });

  it("puts nothing under a database", async () => {
    const database: Partial<CreateDatabaseRequest> & { engine: "postgres" } = { engine: "postgres" };
    await suite.deployed(database);
    const path = `/projects/${PROJECT}/services/db/file-sources`;

    const refused = await suite.api(path, "POST", SETTINGS);

    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused).code).toBe("import_not_available");
    expect((await suite.api<FileSourceList>(path)).body).toEqual({ items: [], volumes: [] });
  });

  it("stops at ten", async () => {
    for (let index = 0; index < 10; index += 1) {
      await added({ sourceFolder: `/srv/${index}` });
    }

    expect(apiErrorOf(await suite.api(BASE, "POST", SETTINGS)).code).toBe("too_many_file_sources");
  });

  it("keeps the key when it changes, and forgets what was compared before", async () => {
    answer({ created: 1, bytes: 10 });
    const source = await added();
    await compare(source);
    expect((await list()).items[0]?.lastComparison).not.toBeNull();

    const changed = await suite.api<FileSource>(`${BASE}/${source.id}`, "PUT", {
      ...SETTINGS,
      host: "new.example.com",
      folder: "uploads",
      exclude: ["css"],
    });

    expect(changed.body).toMatchObject({
      authorizedKey: source.authorizedKey,
      folder: "uploads",
      lastComparison: null,
      lastCopy: null,
    });
  });

  it("takes another key for another folder, since the line that is there still opens the first", async () => {
    const source = await added();
    const privateKey = () => suite.context.deps.db.select().from(fileSources).get()?.sealedPrivateKey;
    const before = privateKey();

    const changed = await suite.api<FileSource>(`${BASE}/${source.id}`, "PUT", {
      ...SETTINGS,
      sourceFolder: "/srv/elsewhere",
    });

    expect(changed.body.authorizedKey).toContain("cd '/srv/elsewhere'");
    expect(changed.body.keyFingerprint).not.toBe(source.keyFingerprint);
    expect((await list()).items[0]).toEqual(changed.body);
    expect(privateKey()).not.toBe(before);
  });

  it("goes with its key when it is removed, or with its service", async () => {
    const [first] = [await added(), await added({ sourceFolder: "/srv/other" })];

    expect((await suite.api(`${BASE}/${first.id}`, "DELETE")).status).toBe(204);
    expect((await list()).items).toHaveLength(1);
    expect((await suite.api(`${BASE}/${first.id}`, "DELETE")).status).toBe(404);

    await suite.run(appPath, "DELETE", { confirm: "web" });
    expect(suite.context.deps.db.select().from(fileSources).all()).toEqual([]);
  });

  it("follows the service to its new name", async () => {
    const source = await added();
    await suite.run(`${appPath}/stop`, "POST", {});

    expect(
      (await suite.api(`${appPath}/rename`, "POST", { projectName: PROJECT, name: "site" })).status,
    ).toBe(200);

    const after = await suite.api<FileSourceList>(`/projects/${PROJECT}/services/site/file-sources`);
    expect(after.body.items.map(({ id }) => id)).toEqual([source.id]);
  });
});

describe("comparing", () => {
  it("says what a copy would do, and does nothing", async () => {
    const source = await added({ folder: "uploads", exclude: ["css", "private"] });
    const helpers = answer({
      there: 100,
      created: 3,
      changed: 2,
      extra: 4,
      extraFolders: 1,
      bytes: 5000,
      lines: [">f+++++++++ 10 a.jpg", ">f.st...... 10 b.jpg"],
    });

    const action = await compare(source);

    expect(action.status, action.log).toBe("succeeded");
    expect((await list()).items[0]).toMatchObject({
      lastCopy: null,
      lastComparison: {
        sourceFiles: 100,
        sourceBytes: 100_000,
        localFiles: 101,
        newFiles: 3,
        changedFiles: 2,
        extraFiles: 4,
        copyBytes: 5000,
        leftOut: 0,
        problems: [],
        examples: [
          { change: "new", path: "a.jpg" },
          { change: "changed", path: "b.jpg" },
          ...[0, 1, 2, 3].map((index) => ({ change: "extra", path: `gone/${index}.jpg` })),
        ],
      },
    });
    expect(helpers).toHaveLength(1);
    expect(optionsOf(helpers[0])).toEqual(
      expect.arrayContaining(["no", "uploads", "--dry-run", "--exclude=/css", "--exclude=/private"]),
    );
    expect(readdirSync(volume())).toEqual([]);
  });

  it("has something to show on a simulated panel", async () => {
    const source = await added();

    expect(await compare(source)).toMatchObject({ status: "succeeded", error: null });
    expect((await list()).items[0]?.lastComparison).toMatchObject({
      sourceFiles: 1210,
      newFiles: 2,
      changedFiles: 1,
      extraFiles: 1,
    });
    expect((await copy(source, { safetyBackup: false })).status).toBe("succeeded");
    expect((await list()).items[0]?.lastCopy).toMatchObject({ copiedFiles: 3, deletedFiles: 0 });
  });

  it("gives rsync the volume, for reading, and nothing else", async () => {
    const source = await added();
    const helpers = answer({});

    await compare(source);

    const { uid, gid } = await import("node:fs").then(({ statSync }) => statSync(volume()));
    expect(helpers[0]).toMatchObject({
      user: `${uid}:${gid}`,
      env: ["LC_ALL=C.UTF-8"],
      binds: [`${volume()}:/volume:ro`],
    });
    // Two that wait for each other would do so for hours.
    expect(optionsOf(helpers[0])).toContain("--timeout=300");
  });

  it("keeps what the other server says first until the container is there to hear it", async () => {
    const source = await added();
    const { docker } = suite.context;
    const start = docker.pipeHelper.bind(docker);
    vi.spyOn(docker, "pipeHelper").mockImplementation(async (options) => {
      await sleep(80);
      return start(options);
    });
    tools.handler = (request) => {
      if (request.command !== "ssh") {
        return undefined;
      }
      request.stdout?.write("its version, ");
      request.stdout?.end("then its files");
      return { exitCode: 0, tail: [] };
    };
    let heard = "";
    docker.pipedHelper = () => async (input) => {
      heard = input;
      return { output: "", errors: rsyncSays({}), exitCode: 0 };
    };

    expect((await compare(source)).status).toBe("succeeded");
    expect(heard).toBe("its version, then its files");
  });

  it("gives ssh the key and the one identity it may meet, and takes both off the disk", async () => {
    const source = await added();
    answer({});
    const seen: Record<string, string> = {};
    tools.handler = (request) => {
      if (request.command === "ssh") {
        seen.key = readFileSync(request.args[request.args.indexOf("-i") + 1] ?? "", "utf8");
        const file = request.args.find((arg) => arg.startsWith("UserKnownHostsFile="));
        seen.path = file?.slice('UserKnownHostsFile="'.length, -1) ?? "";
        seen.hosts = readFileSync(seen.path, "utf8");
        request.stdout?.end();
        return { exitCode: 0, tail: [] };
      }
      return undefined;
    };

    await compare(source);

    expect(seen.key).toContain("BEGIN OPENSSH PRIVATE KEY");
    expect(seen.hosts).toBe(`${HOST} ${HOST_KEY}\n`);
    expect(existsSync(seen.path ?? "")).toBe(false);
    const [ssh] = sshCalls();
    expect(ssh?.args.slice(-6)).toEqual(["deploy", "-p", "22", "--", HOST, "opsifier-list"]);
    expect(ssh?.args).toEqual(
      expect.arrayContaining([
        "StrictHostKeyChecking=yes",
        "BatchMode=yes",
        "GlobalKnownHostsFile=/dev/null",
      ]),
    );
  });

  it("needs somebody to have confirmed whom it talks to", async () => {
    const source = await added({ host: "new.example.com" });

    const refused = await suite.api(`${BASE}/${source.id}/compare`, "POST");

    expect(refused.status).toBe(400);
    expect(apiErrorOf(refused).code).toBe("ssh_host_unknown");
    expect(sshCalls()).toEqual([]);
  });

  it.each([
    [255, ["deploy@old.example.com: Permission denied (publickey)."], /refused the key/],
    [127, ["bash: line 1: opsifier-list: command not found"], /opens the whole account/],
    [1, ["sh: 1: cd: can't cd to /srv/site/files"], /can't open the folder/],
  ])("explains a connection that ended with %i", async (exitCode, said, expected) => {
    const source = await added();
    connectionEnds(exitCode, said);

    const action = await compare(source);

    expect(action.status).toBe("failed");
    expect(action.error).toMatch(expected);
    expect((await list()).items[0]?.lastComparison).toBeNull();
  });

  it("says which folders could not be read, and never that nothing is only here", async () => {
    const source = await added();
    answer({ there: 40, exitCode: 23 });
    otherServerSays(
      "opsifier-list",
      CLOSED,
      "rsync error: some files/attrs were not transferred (see previous errors) (code 23) at main.c(1347) [sender=3.5.0]",
    );

    const action = await compare(source);

    expect(action.status, action.log).toBe("succeeded");
    expect(action.log).toContain("which files are only here is not known");
    expect((await list()).items[0]?.lastComparison).toMatchObject({
      sourceFiles: 40,
      localFiles: null,
      extraFiles: null,
      problems: [`${HOST}:/srv/site/files/closed: Permission denied`],
    });
  });

  it("does not take its word for it when rsync only says that something went wrong", async () => {
    const source = await added();
    answer({ there: 40, exitCode: 23 });

    await compare(source);

    const found = (await list()).items[0]?.lastComparison;
    expect(found?.extraFiles).toBeNull();
    expect(found?.problems).toHaveLength(1);
  });

  it("counts as replaced what has to give way to something else of the same name", async () => {
    put("report", "the only copy");
    symlinkSync("elsewhere", volume("logo.png"));
    const source = await added();
    answer({
      there: 12,
      created: 3,
      lines: [
        ">f+++++++++ 9 logo.png",
        ">f+++++++++ 9 new.png",
        "cd+++++++++ 14 report/",
        ">f+++++++++ 2 report/new.txt",
      ],
    });

    const action = await compare(source);

    expect((await list()).items[0]?.lastComparison).toMatchObject({
      localFiles: 11,
      newFiles: 2,
      changedFiles: 2,
      examples: [
        { change: "changed", path: "logo.png" },
        { change: "changed", path: "report/" },
        { change: "new", path: "new.png" },
        { change: "new", path: "report/new.txt" },
      ],
    });
    expect(action.log).toMatch(/gives way to it: logo\.png, report\/$/m);
  });

  it("ends when the connection does, however much was still to be said", async () => {
    const source = await added();
    connectionEnds(255, []);
    const { docker } = suite.context;
    const cut = docker.pipedHelper;
    docker.pipedHelper = (options) => async (input) => {
      const reply = cut(options);
      return { ...(typeof reply === "function" ? await reply(input) : reply), output: "x".repeat(3_000_000) };
    };

    const action = await compare(source);

    expect(action.error).toMatch(/could not be made, or was cut/);
  });

  it("does not wait for a server that has stopped reading", { timeout: 20_000 }, async () => {
    const source = await added();
    tools.handler = (request) => (request.command === "ssh" ? silentServer(request) : undefined);
    suite.context.docker.pipedHelper = () => async () => ({
      output: "x".repeat(3_000_000),
      errors: "[generator] io timeout after 300 seconds -- exiting\n",
      exitCode: 30,
    });

    const action = await compare(source);

    expect(action.error).toMatch(/^Nothing more came from old\.example\.com for 5 minutes/);
  });

  it("asks nothing of the other server when it is cancelled before it could", async () => {
    await added();
    const row = suite.context.deps.db.select().from(fileSources).all()[0];
    const cancelled = new AbortController();
    const transfer = transferFiles(suite.context.deps, {
      settings: row?.settings ?? (SETTINGS as never),
      sealedPrivateKey: row?.sealedPrivateKey ?? "",
      kind: "copy",
      volumeDirectory: volume(),
      owner: "1000:1000",
      deletions: [],
      signal: cancelled.signal,
    });
    cancelled.abort(new Error("cancelled"));

    await expect(transfer).rejects.toThrow("cancelled");
    expect(sshCalls()).toEqual([]);
  });

  it("does not follow a link the app left in its volume", async () => {
    const source = await added({ folder: "uploads" });
    symlinkSync("/etc", volume("uploads"));
    const helpers = answer({});

    const action = await compare(source);

    expect(action.status).toBe("failed");
    expect(action.error).toMatch(/uploads is not a folder of this volume/);
    expect(helpers).toEqual([]);
  });
});

describe("copying", () => {
  it("looks first, then copies what is new or changed, and deletes nothing", async () => {
    const source = await added({ folder: "uploads" });
    const helpers = answer(
      { there: 50, created: 5, extra: 7, bytes: 900 },
      { there: 50, created: 5, bytes: 900 },
    );

    const action = await copy(source);

    expect(action.status, action.log).toBe("succeeded");
    expect(helpers.map((helper) => optionsOf(helper)[0])).toEqual(["no", "yes"]);
    expect(optionsOf(helpers[1]).some((option) => /delete|dry-run/.test(option))).toBe(false);
    expect(helpers[1]?.binds).toEqual([`${volume()}:/volume`]);
    expect(sshCalls().map(({ args }) => args.at(-1))).toEqual(["opsifier-list", "opsifier-send"]);
    expect((await list()).items[0]).toMatchObject({
      lastComparison: { extraFiles: 7 },
      lastCopy: {
        outcome: "succeeded",
        copiedFiles: 5,
        copiedBytes: 900,
        deletedFiles: 0,
        actionId: action.id,
      },
    });
    expect(await safetyBackups()).toEqual([]);
  });

  it("copies nothing when everything is already there", async () => {
    const source = await added();
    const helpers = answer({ there: 50, extra: 3 });

    const action = await copy(source);

    expect(action.status).toBe("succeeded");
    expect(helpers).toHaveLength(1);
    expect((await list()).items[0]?.lastCopy).toMatchObject({ outcome: "succeeded", copiedFiles: 0 });
  });

  it("stores what was there before a file of it is replaced, unless it is told not to", async () => {
    put("logo.png", "the old one");
    const source = await added();
    answer({ changed: 1, bytes: 10 });

    expect((await copy(source, { safetyBackup: false })).status).toBe("succeeded");
    expect(await safetyBackups()).toEqual([]);

    const action = await copy(source);
    expect(action.status, action.log).toBe("succeeded");
    expect(await safetyBackups()).toHaveLength(1);
  });

  it("copies nothing when that backup can't be taken", async () => {
    put("logo.png", "the old one");
    symlinkSync("/etc/hosts", volume("link"));
    const source = await added();
    const helpers = answer({ changed: 1, bytes: 10 });

    const action = await copy(source);

    expect(action.status).toBe("failed");
    expect(action.error).toMatch(/Nothing was copied, because the safety backup could not be taken/);
    expect(helpers).toHaveLength(1);
    expect((await list()).items[0]?.lastCopy).toMatchObject({ outcome: "failed", copiedFiles: 0 });
  });

  it("deletes what is only here when it is asked to, by the names it counted and no other", async () => {
    put("old.jpg", "x");
    const source = await added({ exclude: ["css"] });
    const helpers = answer(
      { there: 100, extra: 2, extraFolders: 1, lines: [String.raw`*deleting   0 r\#351sum[1].pdf`] },
      { there: 100, extra: 3 },
    );
    tools.handler = (request) => {
      if (request.command !== "ssh") {
        return undefined;
      }
      request.stdout?.end("what the other server sends");
      return { exitCode: 0, tail: [] };
    };

    const action = await copy(source, { deleteExtra: true });

    expect(action.status, action.log).toBe("succeeded");
    const rules = ["R /r�sum\\[1].pdf", "R /gone/0.jpg", "R /gone/1.jpg", "R /gone-0/", ""].join("\0");
    expect(heard).toEqual(["what the other server sends", `${rules}what the other server sends`]);
    // One byte for the letter that was no text.
    expect(optionsOf(helpers[1]).slice(0, 3)).toEqual(["yes", "", String(Buffer.byteLength(rules) - 2)]);
    const options = optionsOf(helpers[1]).filter((option) => /delete|filter|exclude|from0/.test(option));
    expect(options).toEqual([
      "--delete-after",
      "--exclude=/css",
      "--from0",
      "--filter=merge /run/names",
      "--filter=P *",
    ]);
    expect((await list()).items[0]?.lastCopy).toMatchObject({ outcome: "succeeded", deletedFiles: 3 });
    expect(await safetyBackups()).toHaveLength(1);
  });

  it("deletes nothing when more is only here than it can name", async () => {
    const source = await added();
    const helpers = answer({ there: 900_000, extra: 50_001 });

    const action = await copy(source, { deleteExtra: true });

    expect(action.error).toMatch(/^More than 50,000 files and folders are only here.*Nothing was copied/);
    expect(helpers).toHaveLength(1);
  });

  it("stores what was there when a file gives way to a folder, which rsync would not say", async () => {
    put("report", "the only copy");
    const source = await added();
    answer({ created: 1, lines: ["cd+++++++++ 14 report/", ">f+++++++++ 2 report/new.txt"] });

    expect((await copy(source)).status).toBe("succeeded");
    expect(await safetyBackups()).toHaveLength(1);
  });

  it("copies nothing that would leave the disk full", async () => {
    const source = await added();
    const helpers = answer({ created: 1, bytes: 2_000_000_000 });
    disk.freeBytes = 2_300_000_000;

    const action = await copy(source);

    expect(action.error).toMatch(
      /there is 2\.0 GB to copy, 2\.3 GB is free, and 500\.0 MB of that is left alone/,
    );
    expect(helpers).toHaveLength(1);
  });

  it("stops before the disk is full when more comes than was counted", async () => {
    const source = await added();
    answer({ created: 1, bytes: 10 });
    disk.freeBytes = 5_000_000_000;
    tools.handler = (request) => {
      if (request.command !== "ssh") {
        return undefined;
      }
      if (request.args.at(-1) === "opsifier-list") {
        request.stdout?.end();
        return { exitCode: 0, tail: [] };
      }
      disk.freeBytes = 400_000_000;
      return silentServer(request);
    };

    const action = await copy(source);

    expect(action.status).toBe("failed");
    expect(action.error).toMatch(
      /^This server's disk is nearly full, 400\.0 MB is left, so the copy was stopped/,
    );
    expect((await list()).items[0]?.lastCopy).toMatchObject({ outcome: "failed" });
  });

  it.each([
    [
      "a tenth of the files is the limit",
      { there: 80, extra: 20 },
      {},
      /20 files of the 100 here would be deleted, 20 %, and the limit is 10 %/,
    ],
    [
      "the limit asked for counts",
      { there: 94, extra: 6 },
      { deleteLimitPercent: 5 },
      /6\.0 %, and the limit is 5 %/,
    ],
    [
      "an empty folder there never empties the one here",
      { there: 0, extra: 3 },
      { deleteLimitPercent: 100 },
      /holds no file/,
    ],
    [
      "a folder that can't be read there would look like one that is gone",
      {
        there: 100,
        exitCode: 23,
        lines: [CLOSED],
      },
      {},
      /Some folders can't be read/,
    ],
  ])("stops before anything changes: %s", async (_why, found, choices, expected) => {
    const source = await added();
    const helpers = answer(found);

    const action = await copy(source, { deleteExtra: true, ...choices });

    expect(action.status).toBe("failed");
    expect(action.error).toMatch(expected);
    expect(action.error).toMatch(/Nothing was copied or deleted/);
    expect(helpers).toHaveLength(1);
  });

  it("goes on when asked to accept as much", async () => {
    const source = await added();
    const helpers = answer({ there: 80, extra: 20 });

    const action = await copy(source, { deleteExtra: true, deleteLimitPercent: 20, safetyBackup: false });

    expect(action.status, action.log).toBe("succeeded");
    expect(helpers).toHaveLength(2);
  });

  it("does not call it a success when some files could not be read", async () => {
    const source = await added();
    answer(
      { there: 50, created: 5, bytes: 900 },
      {
        there: 50,
        created: 4,
        bytes: 700,
        exitCode: 23,
        lines: [
          'rsync: [sender] send_files failed to open "/srv/site/files/closed.pdf": Permission denied (13)',
        ],
      },
    );

    const action = await copy(source);

    expect(action.status).toBe("failed");
    expect(action.error).toBe(
      `4 files copied, 700 B, but not everything could be: ${HOST}:/srv/site/files/closed.pdf: Permission denied`,
    );
    expect((await list()).items[0]?.lastCopy).toMatchObject({ outcome: "partial", copiedFiles: 4 });
  });

  it("does not say that everything is here when a folder there could not be read", async () => {
    const source = await added();
    const helpers = answer({ there: 50, exitCode: 23 });
    otherServerSays("opsifier-list", CLOSED);

    const action = await copy(source);

    expect(action.status).toBe("failed");
    expect(action.error).toBe(
      `Every file that could be read is already here, but not everything could be: ${HOST}:/srv/site/files/closed: Permission denied`,
    );
    expect(helpers).toHaveLength(1);
    expect((await list()).items[0]?.lastCopy).toMatchObject({ outcome: "partial", copiedFiles: 0 });
  });

  it("says that nothing was deleted when a file that could not be read kept it from that", async () => {
    const source = await added();
    answer(
      { there: 50, created: 5, extra: 2, bytes: 900 },
      { there: 50, created: 4, bytes: 700, exitCode: 23 },
    );
    otherServerSays(
      "opsifier-send",
      'rsync: [sender] send_files failed to open "/srv/site/files/closed.pdf": Permission denied (13)',
    );

    const action = await copy(source, { deleteExtra: true });

    expect(action.status).toBe("failed");
    expect(action.error).toMatch(
      /^4 files copied, 700 B, and none deleted, but .*closed\.pdf: Permission denied$/,
    );
  });

  it("wants the name of the volume, typed", async () => {
    const source = await added();

    const refused = await suite.api(`${BASE}/${source.id}/copy`, "POST", { confirm: "web" });

    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused).code).toBe("confirmation_mismatch");
    expect(sshCalls()).toEqual([]);
  });

  it("ends the connection when it is cancelled, and says so", async () => {
    const source = await added();
    let connected: () => void = () => {};
    const connecting = new Promise<void>((resolve) => {
      connected = resolve;
    });
    answer({ created: 1, bytes: 10 });
    tools.handler = (request) =>
      request.command === "ssh"
        ? new Promise((_resolve, reject) => {
            connected();
            request.signal?.addEventListener("abort", () => reject(request.signal?.reason), { once: true });
          })
        : undefined;

    const started = await suite.api<ActionEntry>(`${BASE}/${source.id}/copy`, "POST", { confirm: "data" });
    await connecting;
    expect((await suite.api(`${BASE}/${source.id}`, "DELETE")).status).toBe(409);
    expect((await list()).items[0]?.lastCopy).toBeNull();
    await suite.api(`/actions/${started.body.id}/cancel`, "POST");

    expect((await suite.waitFor(started.body.id)).status).toBe("cancelled");
    expect((await list()).items[0]?.lastCopy).toMatchObject({ outcome: "cancelled" });
  });
});

describe("a copy nobody saw the end of", () => {
  it("leaves no figure standing that it may have changed", async () => {
    const source = await added();
    answer({ created: 3, bytes: 30 });
    let copying: () => void = () => {};
    const underWay = new Promise<void>((resolve) => {
      copying = resolve;
    });
    tools.handler = (request) => {
      if (request.command !== "ssh") {
        return undefined;
      }
      request.stdout?.end();
      if (request.args.at(-1) === "opsifier-list") {
        return { exitCode: 0, tail: [] };
      }
      copying();
      return new Promise((_resolve, reject) => {
        request.signal?.addEventListener("abort", () => reject(request.signal?.reason), { once: true });
      });
    };

    const started = await suite.api<ActionEntry>(`${BASE}/${source.id}/copy`, "POST", { confirm: "data" });
    await underWay;

    // All that is left of it when the panel stops here.
    const [now] = (await list()).items;
    expect(now?.lastCopy).toMatchObject({ actionId: started.body.id, outcome: "unfinished", copiedFiles: 0 });
    expect(now && fileSourceStanding(now)).toBe("copy-unfinished");
    await suite.api(`/actions/${started.body.id}/cancel`, "POST");
    await suite.waitFor(started.body.id);
  });
});

describe("who may", () => {
  it.each(["operator", "maintainer"] as const)("an %s", async (role) => {
    const source = await added();
    answer({});
    const cookie = await signInMember(suite.context.app, suite.cookie, "bob@example.com", [
      { project: PROJECT, role },
    ]);
    const as = (path: string, method: string, body?: unknown) =>
      call(suite.context.app, `/api/v1${path}`, { method, body, cookie, origin: TEST_ORIGIN });
    const settles = role === "maintainer";

    expect((await as(BASE, "GET")).status).toBe(200);
    expect((await as(BASE, "POST", SETTINGS)).status).toBe(settles ? 201 : 403);
    expect((await as(`${BASE}/${source.id}`, "PUT", SETTINGS)).status).toBe(settles ? 200 : 403);
    expect((await as(`${BASE}/${source.id}/compare`, "POST")).status).toBe(202);
  });

  it("nobody but an administrator, for a service that reaches the server", async () => {
    const source = await added();
    const mounted = await suite.api(`${appPath}/storage/mounts`, "POST", {
      type: "bind",
      hostPath: "/srv",
      mountPath: "/srv",
    });
    expect(mounted.status, JSON.stringify(mounted.body)).toBeLessThan(300);
    const cookie = await signInMember(suite.context.app, suite.cookie, "bob@example.com", [
      { project: PROJECT, role: "maintainer" },
    ]);

    const refused = await call(suite.context.app, `/api/v1${BASE}/${source.id}/compare`, {
      method: "POST",
      cookie,
      origin: TEST_ORIGIN,
    });

    expect(refused.status).toBe(403);
  });
});
