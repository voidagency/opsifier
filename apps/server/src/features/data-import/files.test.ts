import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Duplex } from "node:stream";
import { gzipSync } from "node:zlib";
import type {
  ActionEntry,
  BackupEntry,
  BackupsDocument,
  ImportOptions,
  RestoreEntry,
  UploadFilesQuery,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecOptions, ExecSession } from "../../core/docker";
import { call, signInMember, TEST_EMAIL, TEST_ORIGIN } from "../../testing/harness";
import { framed } from "../backups/testing";
import { SUCCESS_MARKER } from "../databases/exec";
import { apiErrorOf, type DatabaseTestContext, PROJECT, setupDatabaseTests } from "../databases/testing";
import { type TarEntry, tarArchive } from "../service-tabs/source/build/archive-testing";
import { BUILT_IN_PROVIDER_ID } from "../storage-providers/service";

const hasBsdtar = spawnSync("bsdtar", ["--version"]).error === undefined;

const appPath = `/projects/${PROJECT}/services/web`;
const importPath = `${appPath}/import`;
const MOUNT = "/data";

let suite: DatabaseTestContext;
let container: LocalContainer;

const volume = (...path: string[]): string =>
  join(suite.context.dataDir, "projects", PROJECT, "web", "volumes", "data", ...path);
const inVolume = (path: string): string => readFileSync(volume(path), "utf8");
const put = (path: string, text: string): void => {
  mkdirSync(dirname(volume(path)), { recursive: true });
  writeFileSync(volume(path), text);
};

interface LocalContainer {
  execs: ExecOptions[];
  /** Called before the first command, the one that looks at the folder. */
  beforeLooking?: () => void;
  /** Called before the second one, which unpacks. */
  beforeUnpacking?: () => void;
  /** What every command answers, instead of running. */
  answer?: { output: string; exitCode: number };
}

/**
 * The container is this machine: the panel's scripts really run, in a shell that finds the volume's own
 * folder where the container mounts it, and no mask, as with some versions of Docker. The user they are
 * given is only recorded.
 */
function localContainer(): LocalContainer {
  const state: LocalContainer = { execs: [] };
  vi.spyOn(suite.context.docker, "execAttach").mockImplementation(async (options): Promise<ExecSession> => {
    state.execs.push(options);
    [state.beforeLooking, state.beforeUnpacking][state.execs.length - 1]?.();
    const [program = "", ...args] = options.command.map((arg) =>
      arg === MOUNT || arg.startsWith(`${MOUNT}/`) ? `${volume()}${arg.slice(MOUNT.length)}` : arg,
    );
    const { answer } = state;
    const child =
      answer === undefined
        ? spawn("sh", ["-c", 'umask 0; exec "$@"', "sh", program, ...args])
        : spawn("sh", ["-c", 'printf "%s" "$1"; exit "$2"', "sh", answer.output, String(answer.exitCode)]);
    child.stdin.on("error", () => {});
    const stream = new Duplex({
      read() {},
      write: (chunk: Buffer, _encoding, callback) => {
        child.stdin.write(chunk, () => callback());
      },
      final: (callback) => {
        child.stdin.end();
        callback();
      },
    });
    child.stdout.on("data", (chunk: Buffer) => stream.push(framed(1, chunk)));
    child.stderr.on("data", (chunk: Buffer) => stream.push(framed(2, chunk)));
    const exited = new Promise<number | null>((resolve) => {
      child.once("close", (code) => {
        stream.push(null);
        resolve(code);
      });
    });
    return {
      stream,
      resize: async () => {},
      exited: () => exited,
      terminate: async () => {
        child.kill("SIGKILL");
      },
    };
  });
  return state;
}

beforeEach(async () => {
  suite = await setupDatabaseTests();
  expect(
    (await suite.api(`/projects/${PROJECT}/services`, "POST", { name: "web", type: "app" })).status,
  ).toBe(201);
  await suite.api(`${appPath}/source`, "PUT", { type: "image", image: "alpine:3.20" });
  await suite.api(`${appPath}/storage/mounts`, "POST", { type: "volume", name: "data", mountPath: MOUNT });
  expect((await suite.run(`${appPath}/deploy`, "POST", {})).status).toBe("succeeded");
  mkdirSync(volume(), { recursive: true });
  container = localContainer();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await suite.close();
});

const tgz = (entries: readonly TarEntry[]): Buffer => gzipSync(tarArchive(entries));

function upload(data: Buffer, query: Partial<UploadFilesQuery> = {}, cookie = suite.cookie) {
  const search = new URLSearchParams({
    fileName: "files.tar.gz",
    volumeName: "data",
    confirm: "data",
    ...(query as Record<string, string>),
  });
  return call<ActionEntry>(suite.context.app, `/api/v1${importPath}/files/upload?${search}`, {
    method: "POST",
    rawBody: new Blob([new Uint8Array(data)]),
    cookie,
    origin: TEST_ORIGIN,
    headers: { "content-type": "application/octet-stream" },
  });
}

async function imported(data: Buffer, query: Partial<UploadFilesQuery> = {}) {
  const accepted = await upload(data, query);
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
  return suite.waitFor(accepted.body.id);
}

const history = async () => (await suite.api<BackupsDocument>(`${appPath}/backups`)).body;
const lastImport = async () => (await history()).restores[0] as RestoreEntry;
const tmpEntries = (): string[] => {
  const directory = join(suite.context.dataDir, "tmp");
  return existsSync(directory) ? readdirSync(directory) : [];
};
/** They go once the Action has ended, so not always before its end is known. */
const noFilesLeft = () => vi.waitFor(() => expect(tmpEntries()).toEqual([]));

describe.skipIf(!hasBsdtar)("an archive sent to a volume", () => {
  it("is offered for the volumes an app is deployed with", async () => {
    expect((await suite.api<ImportOptions>(importPath)).body).toMatchObject({
      sql: false,
      volumes: [{ name: "data", path: MOUNT }],
    });
  });

  it("adds its files to what is there, after a safety backup", async () => {
    put("kept.txt", "kept");
    put("logo.svg", "old");
    const action = await imported(
      tgz([
        { name: "logo.svg", content: "new" },
        { name: "2026/", type: "5", mode: 0o755 },
        { name: "2026/été.jpg", content: "photo" },
      ]),
    );

    expect(action.status, action.log).toBe("succeeded");
    expect(action.title).toBe("Import files into volume data of shop/web");
    expect([inVolume("kept.txt"), inVolume("logo.svg"), inVolume("2026/été.jpg")]).toEqual([
      "kept",
      "new",
      "photo",
    ]);
    expect(action.log).toContain("The archive is complete: 2 files, 1 folder, 8 B");

    const { backups, restores } = await history();
    const safety = backups[0] as BackupEntry;
    expect(safety).toMatchObject({
      origin: "safety",
      kind: "volume",
      name: "Before import",
      status: "succeeded",
    });
    expect(restores).toEqual([
      expect.objectContaining({
        imported: true,
        kind: "volume",
        scope: "volume",
        volumeName: "data",
        databaseName: null,
        sourcePath: "files.tar.gz",
        status: "succeeded",
        phase: "done",
        safetyBackupId: safety.id,
        unresolved: false,
        actorEmail: TEST_EMAIL,
      }),
    ]);
    await noFilesLeft();
  });

  it("is written by whoever has the folder, once root has looked at it", async () => {
    expect((await imported(tgz([{ name: "a", content: "a" }]))).status).toBe("succeeded");
    const { uid, gid } = statSync(volume());
    expect(container.execs.map(({ user }) => user)).toEqual(["0:0", `${uid}:${gid}`]);
  });

  it("says what an app that isn't root can't read in a folder of root's", async () => {
    const archive = tgz([
      { name: "index.html", content: "open" },
      { name: "settings.php", content: "shut", mode: 0o440 },
    ]);
    const warning = "the archive closes 1 of its files and folders to other users";
    expect((await imported(archive)).log).not.toContain(warning);

    container.execs = [];
    container.answer = { output: `owner 0:0\n${SUCCESS_MARKER}\n`, exitCode: 0 };
    container.beforeUnpacking = () => {
      container.answer = undefined;
    };
    const action = await imported(archive);
    expect(action.status, action.log).toBe("succeeded");
    expect(container.execs[1]?.user).toBe("0:0");
    expect(action.log).toContain(
      `The folder belongs to root, so everything imported will too, and ${warning}`,
    );
  });

  it("makes the folder it goes into, and then has nothing to back up", async () => {
    put("kept.txt", "kept");
    const archive = tgz([
      { name: "a.txt", content: "a", mode: 0o664 },
      { name: "on the way/b.txt", content: "b" },
    ]);
    const action = await imported(archive, { folder: "/sites/my files/" });
    expect(action.status, action.log).toBe("succeeded");
    expect(inVolume("sites/my files/a.txt")).toBe("a");
    const modeOf = (path: string) => (statSync(volume(path)).mode & 0o777).toString(8);
    expect(["sites", "sites/my files", "sites/my files/on the way"].map(modeOf)).toEqual([
      "755",
      "755",
      "755",
    ]);
    expect(modeOf("sites/my files/a.txt")).toBe("664");
    expect((await history()).backups).toEqual([]);
  });

  it("takes no safety backup when told not to", async () => {
    put("a.txt", "old");
    const action = await imported(tgz([{ name: "a.txt", content: "new" }]), { safetyBackup: "false" });
    expect(action.status, action.log).toBe("succeeded");
    expect(inVolume("a.txt")).toBe("new");
    expect((await history()).backups).toEqual([]);
  });

  it("can leave out the folder everything is in", async () => {
    const files = [{ name: "files/logo.svg", content: "logo" }];
    const kept = await imported(tgz(files));
    expect(kept.log).toContain("Everything in it is in one folder, files, which is kept");
    expect(inVolume("files/logo.svg")).toBe("logo");
    const left = await imported(tgz(files), { stripTopFolder: "true" });
    expect(left.status, left.log).toBe("succeeded");
    expect(inVolume("logo.svg")).toBe("logo");
  });

  it("warns that links will be in the way of the next backup", async () => {
    const action = await imported(
      tgz([
        { name: "releases/1/a", content: "a" },
        { name: "current", type: "2", link: "releases/1" },
      ]),
    );
    expect(action.status, action.log).toBe("succeeded");
    expect(inVolume("current/a")).toBe("a");
    expect(action.log).toContain("It holds 1 symbolic link. A backup of this volume refuses links");

    // Which the next import is told before anything is sent, and how to go on.
    const more = tgz([{ name: "b", content: "b" }]);
    const refused = await upload(more);
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused)).toMatchObject({
      code: "safety_backup_impossible",
      params: { path: "current" },
      message: expect.stringContaining("current is a symbolic link"),
    });
    expect((await imported(more, { safetyBackup: "false" })).status).toBe("succeeded");
    // A folder that holds nothing has nothing to lose, so no backup is asked of the volume.
    expect((await imported(more, { folder: "releases/2" })).status).toBe("succeeded");
  });

  it("writes nothing when the safety backup fails after all", async () => {
    put("kept.txt", "kept");
    container.beforeLooking = () => symlinkSync("kept.txt", volume("link"));
    const action = await imported(tgz([{ name: "b", content: "b" }]));
    expect(action.status).toBe("failed");
    expect(action.error).toContain("Nothing was imported, because the safety backup could not be taken");
    expect(action.error).toContain("import again and leave it out");
    expect(existsSync(volume("b"))).toBe(false);
  });

  it("writes nothing when the archive cannot be unpacked whole", async () => {
    put("kept.txt", "kept");
    const action = await imported(
      tgz([
        { name: "a.txt", content: "a" },
        { name: "../../escape.txt", content: "x" },
      ]),
    );
    expect(action.status).toBe("failed");
    expect(action.error).toContain("would escape its folder");
    expect(readdirSync(volume())).toEqual(["kept.txt"]);
    expect((await history()).backups).toEqual([]);
    expect(await lastImport()).toMatchObject({ status: "failed", phase: "verifying", unresolved: false });
    await noFilesLeft();
  });

  it("says what went wrong and what is left when the container's tar stops", async () => {
    put("a/inside.txt", "a folder that is in the way");
    const action = await imported(tgz([{ name: "a", content: "a file" }]));
    expect(action.status).toBe("failed");
    expect(action.error).toMatch(
      /^The archive could not be unpacked in full\. Some of its files may already/,
    );
    expect(action.error).toContain("The safety backup holds what was there before.");
    // What tar said is there too: one says that a directory is in the way, another that the name exists.
    expect(action.error).toMatch(/directory|exists/i);
    const entry = await lastImport();
    expect(entry).toMatchObject({ status: "failed", phase: "importing", unresolved: false });
    expect(entry.safetyBackupId).not.toBeNull();
    // Nothing has to be settled before the next one.
    expect((await imported(tgz([{ name: "b", content: "b" }]))).status).toBe("succeeded");
  });

  it("stops when it is cancelled", async () => {
    const accepted = await upload(tgz([{ name: "a", content: "a" }]));
    container.beforeUnpacking = () => suite.context.deps.actions.cancel(accepted.body.id);
    const action = await suite.waitFor(accepted.body.id);
    expect(action.status).toBe("cancelled");
    expect(action.log).toContain("Some of its files may already be in the volume.");
    expect(await lastImport()).toMatchObject({ status: "cancelled", error: null });
  });
});

describe("a folder that cannot receive files", () => {
  const ONE = tgz([{ name: "a", content: "a" }]);

  it("may be a file", async () => {
    put("sites", "not a folder");
    expect((await imported(ONE, { folder: "sites" })).error).toBe(
      "There is a file where this folder should be.",
    );
    expect((await imported(ONE, { folder: "sites/default" })).error).toBe(
      "There is a file where this folder should be.",
    );
  });

  it("may lead out of the volume, by itself or on the way", async () => {
    symlinkSync(suite.context.dataDir, volume("out"));
    for (const folder of ["out", "out/new"]) {
      expect((await imported(ONE, { folder })).error).toBe(
        "This folder is a link that leads out of the volume.",
      );
    }
    expect(existsSync(join(suite.context.dataDir, "a"))).toBe(false);
  });

  it.each([
    ['OCI runtime exec failed: exec: "sh": executable file not found in $PATH: unknown', 127, "has no shell"],
    ["no-tar\nopsifier-ok", 0, "has no tar program"],
    ["sh: cd: can't cd to /data: No such file or directory", 2, "Could not look into the volume: sh: cd"],
  ])("may be in a container without what it takes: %s", async (output, exitCode, error) => {
    container.answer = { output, exitCode };
    expect((await imported(ONE)).error).toContain(error);
  });
});

describe("an import of files", () => {
  const ONE = tgz([{ name: "a", content: "a" }]);

  it("is refused for a volume the service does not have, and for a database", async () => {
    const unknown = await upload(ONE, { volumeName: "other", confirm: "other" });
    expect([unknown.status, apiErrorOf(unknown).code]).toEqual([409, "volume_missing"]);

    vi.restoreAllMocks();
    await suite.deployed({ engine: "postgres", databaseName: "app" });
    const search = new URLSearchParams({ fileName: "a.zip", volumeName: "data", confirm: "data" });
    const database = await call(
      suite.context.app,
      `/api/v1/projects/${PROJECT}/services/db/import/files/upload?${search}`,
      {
        method: "POST",
        rawBody: new Blob(["x"]),
        cookie: suite.cookie,
        origin: TEST_ORIGIN,
        headers: { "content-type": "application/octet-stream" },
      },
    );
    expect([database.status, apiErrorOf(database).code]).toEqual([409, "import_not_available"]);
  });

  it.each([
    [{ fileName: "dump.sql" }, "fileName"],
    [{ folder: "../other" }, "folder"],
    [{ folder: "a//b" }, "folder"],
  ])("checks what it is asked: %j", async (query, field) => {
    const answer = await upload(ONE, query);
    expect(answer.status).toBe(400);
    expect(Object.keys(apiErrorOf(answer).fields ?? {})).toEqual([field]);
  });

  it("needs the name of the volume typed, and a running service", async () => {
    expect(apiErrorOf(await upload(ONE, { confirm: "dat" })).code).toBe("confirmation_mismatch");
    await suite.run(`${appPath}/stop`);
    const stopped = await upload(ONE);
    expect(apiErrorOf(stopped).message).toBe("Start this service before importing into it.");
  });

  it.skipIf(!hasBsdtar)("is open to an operator of the project, and to nobody below", async () => {
    const signInAs = (role: "viewer" | "operator") =>
      signInMember(suite.context.app, suite.cookie, `${role}@example.com`, [{ project: PROJECT, role }]);
    const accepted = await upload(ONE, {}, await signInAs("operator"));
    expect(accepted.status).toBe(202);
    expect((await suite.waitFor(accepted.body.id)).status).toBe("succeeded");
    expect((await upload(ONE, {}, await signInAs("viewer"))).status).toBe(403);
  });

  it.skipIf(!hasBsdtar)("can take an archive from a storage provider", async () => {
    const stored = join(suite.context.dataDir, "backups", "exports/files.tar.gz");
    mkdirSync(dirname(stored), { recursive: true });
    writeFileSync(stored, ONE);
    const request = {
      storageProviderId: BUILT_IN_PROVIDER_ID,
      path: "exports/files.tar.gz",
      volumeName: "data",
      confirm: "data",
    };
    const action = await suite.run(`${importPath}/files`, "POST", request);
    expect(action.status, action.log).toBe("succeeded");
    expect(inVolume("a")).toBe("a");
    expect(await lastImport()).toMatchObject({ sourcePath: "exports/files.tar.gz", kind: "volume" });

    const notAnArchive = await suite.api(`${importPath}/files`, "POST", { ...request, path: "dump.sql" });
    expect(apiErrorOf(notAnArchive).fields).toHaveProperty("path");
  });
});
