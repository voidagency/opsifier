import type { ActionEntry, UnkeptFiles } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { call, createTestContext, setupAdmin, TEST_ORIGIN, type TestContext } from "../../../testing/harness";

const SERVICE = "/projects/shop/services/web";
const IMAGE = "shop/web:1";
const NOTHING = { lookedAt: null, folders: [], others: 0, partial: false, dataFolders: [] };

let context: TestContext;
let cookie: string;

beforeEach(async () => {
  context = await createTestContext();
  cookie = await setupAdmin(context.app);
  await api("/projects", "POST", { name: "shop" });
  await api("/projects/shop/services", "POST", { name: "web" });
  await api(`${SERVICE}/source`, "PUT", { image: IMAGE });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await context.close();
});

function api<T = unknown>(path: string, method = "GET", body?: unknown) {
  return call<T>(context.app, `/api/v1${path}`, { method, body, cookie, origin: TEST_ORIGIN });
}

async function deploy(): Promise<string> {
  const accepted = await api<ActionEntry>(`${SERVICE}/deploy`, "POST");
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    const { body } = await api<ActionEntry & { log: string }>(`/actions/${accepted.body.id}`);
    if (body.status !== "queued" && body.status !== "running") {
      expect(body.status, body.log).toBe("succeeded");
      return body.log;
    }
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  throw new Error("The deployment did not finish");
}

const unkept = async (service = SERVICE) => (await api<UnkeptFiles>(`${service}/storage/unkept`)).body;
const paths = async () => (await unkept()).folders.map(({ path }) => path);
const minutes = (count: number) => new Date(Date.now() + count * 60_000);

/** Written by the service once it had started, unless told when. */
function write(files: Record<string, string | { at?: Date; inImage?: boolean }>): void {
  const container = context.docker.containersOf("shop_web")[0] as string;
  for (const [path, how] of Object.entries(files)) {
    const options = typeof how === "string" ? {} : how;
    context.docker.writeInContainer(container, path, typeof how === "string" ? how : "x", {
      at: minutes(5),
      ...options,
    });
  }
}

const addVolume = (mountPath: string, name = "files") =>
  api(`${SERVICE}/storage/mounts`, "POST", { type: "volume", name, mountPath });

describe("what a service writes where nothing is mounted", () => {
  it("is told by the folder to put on a volume", async () => {
    await deploy();
    const last = minutes(9);
    write({
      "/app/uploads/a.txt": "abc",
      "/app/uploads/deep/er/b.txt": { at: last },
      "/app/settings.json": { inImage: true },
    });

    const { lookedAt, ...found } = await unkept();

    expect(lookedAt).toBe(new Date(context.deps.now()).toISOString());
    expect(found).toEqual({
      folders: [
        // Outside the image from there on.
        { path: "/app/uploads", files: 2, bytes: 4, lastWrittenAt: last.toISOString(), inImage: false },
        { path: "/app", files: 1, bytes: 1, lastWrittenAt: expect.any(String), inImage: true },
      ],
      others: 0,
      partial: false,
      dataFolders: [],
    });
  });

  it("leaves out what it can do without, and what it writes again each time it starts", async () => {
    await deploy();
    write({
      "/tmp/a": "x",
      "/var/log/web/access.log": "x",
      "/var/cache/a": "x",
      "/app/.next/cache/page": "x",
      "/app/node_modules/.cache/a": "x",
      "/data/sessions/a": "x",
      "/app/config.php": { at: new Date() },
      "/app/started.txt": { at: minutes(1) },
    });
    expect((await unkept()).folders).toEqual([]);

    // A file by that name is one like any other.
    write({ "/data/cache": "x" });
    context.advance(6 * 60_000);
    expect(await paths()).toEqual(["/data"]);
  });

  it("names the folder that holds those a program shares its files out in", async () => {
    await deploy();
    for (const folder of ["2026-12", "2026/12/31", "a", "4f", "0a1b2c3d4e5f"]) {
      context.docker.imageFolders.add("/app/files");
      context.docker.imageFolders.add(`/app/files/${folder.split("/")[0]}`);
      write({ [`/app/files/${folder}/photo.jpg`]: "x" });
    }
    // Words, whatever letters they are made of.
    context.docker.imageFolders.add("/app/files/feed");
    write({ "/app/files/feed/a.xml": "x" });
    expect((await unkept()).folders.map(({ path, files }) => [path, files])).toEqual([
      ["/app/files", 5],
      ["/app/files/feed", 1],
    ]);
  });

  it("doesn't take a mount, nor what is on it, for something the service wrote", async () => {
    await api(`${SERVICE}/storage/mounts`, "POST", {
      type: "file",
      mountPath: "/app/keys/private.key",
      content: "x",
    });
    await deploy();
    // Docker leaves an empty file in the container for it to be mounted on.
    write({ "/app/keys/private.key": "" });
    expect((await unkept()).folders).toEqual([]);
  });

  it("names the image's data folders that have nothing to keep them, a mount above included", async () => {
    context.docker.imageDataFolders.set(IMAGE, ["/data", "/srv/data", "/tmp/scratch", "/var/lib/app"]);
    await addVolume("/var/lib");
    await addVolume("/srv/data/chosen");
    const log = await deploy();
    expect((await unkept()).dataFolders).toEqual(["/data", "/var/lib/app"]);
    expect(log).toContain("The image keeps its data in /data, where nothing is mounted");
    expect(log).toContain(
      "The image keeps its data in /var/lib/app, and what is mounted at /var/lib doesn't hold it: each container gets an empty folder of its own there. Mount the volume at /var/lib/app instead",
    );
    await addVolume("/var/lib/app");
    expect((await unkept()).dataFolders).toEqual(["/data"]);
  });

  it("no longer names a folder that was put on a volume, before the service is deployed again", async () => {
    context.docker.imageDataFolders.set(IMAGE, ["/data"]);
    await deploy();
    write({ "/app/uploads/a.txt": "x", "/app/uploads2/a.txt": "x" });
    expect(await paths()).toEqual(["/app/uploads", "/app/uploads2"]);

    await addVolume("/app/uploads");
    expect(await paths()).toEqual(["/app/uploads2"]);
    context.docker.imageLinks.set("/web", "/app");
    await addVolume("/web/uploads2");
    expect(await paths()).toEqual([]);
    await addVolume("/data");
    expect((await unkept()).dataFolders).toEqual([]);
  });

  it("is counted up to a point", async () => {
    await deploy();
    write(Object.fromEntries(Array.from({ length: 2005 }, (_, index) => [`/app/uploads/${index}.txt`, "x"])));
    expect(await unkept()).toMatchObject({ partial: true, folders: [{ path: "/app/uploads", files: 2000 }] });

    // What a service unpacks as it starts must not hide what it was sent since.
    await deploy();
    const start = { at: new Date() };
    write(Object.fromEntries(Array.from({ length: 2005 }, (_, index) => [`/app/code/${index}.js`, start])));
    write({ "/app/zone/photos/a.jpg": "x" });
    expect(await unkept()).toMatchObject({
      partial: true,
      folders: [{ path: "/app/zone", files: 1 }],
    });

    await deploy();
    write(Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`/app/folder-${index}/a.txt`, "x"])));
    const found = await unkept();
    expect(found).toMatchObject({ partial: false, others: 2 });
    expect(found.folders).toHaveLength(10);
  });

  it("is looked at once for those who ask within some minutes, and again once the service was replaced", async () => {
    await deploy();
    const looks = vi.spyOn(context.docker, "containerWrites");
    const [one, other] = await Promise.all([unkept(), unkept()]);
    expect(one).toEqual(other);
    expect(looks).toHaveBeenCalledTimes(1);

    context.advance(4 * 60_000);
    await unkept();
    expect(looks).toHaveBeenCalledTimes(1);
    context.advance(2 * 60_000);
    await unkept();
    expect(looks).toHaveBeenCalledTimes(2);

    await deploy();
    looks.mockClear();
    await unkept();
    expect(looks).toHaveBeenCalledTimes(1);
  });

  it("is asked again after Docker failed to answer", async () => {
    await deploy();
    context.docker.failNext("containerWrites");
    expect((await api(`${SERVICE}/storage/unkept`)).status).toBeGreaterThanOrEqual(500);
    expect((await unkept()).lookedAt).not.toBeNull();
  });

  it("has nothing to say of a service that doesn't run, nor of a database", async () => {
    expect(await unkept()).toEqual(NOTHING);
    await api("/projects/shop/databases", "POST", { name: "db", engine: "postgres" });
    const looks = vi.spyOn(context.docker, "containerWrites");
    expect(await unkept("/projects/shop/services/db")).toEqual(NOTHING);
    expect(looks).not.toHaveBeenCalled();
    expect((await api("/projects/shop/services/none/storage/unkept")).status).toBe(404);
  });
});

describe("the log of a deployment", () => {
  it("says what goes with the version it replaces", async () => {
    expect(await deploy()).not.toContain("where nothing is mounted");
    const container = context.docker.containersOf("shop_web")[0] as string;
    write({
      "/app/files/1.txt": "abc",
      "/app/files/2.txt": "abc",
      "/app/invoices/1.txt": "abc",
      "/app/keys/1.txt": "x",
      "/app/photos/1.txt": "x",
      "/app/reports/1.txt": "x",
    });

    const log = await deploy();

    expect(log).toContain(
      "the next one starts without them: /app/files (2 files, 6 B), /app/invoices (1 file, 3 B), /app/keys (1 file, 1 B), and 2 more folders.",
    );
    expect(log).toContain(`They stay in the container ${container.slice(0, 12)} until the server is next`);
    expect(log).toContain("To keep such files, put their folder on a volume.");
    expect(log).not.toContain("The image has files of its own");
    // The one that runs now wrote nothing.
    expect(await deploy()).not.toContain("where nothing is mounted");
  });

  it("says what a volume does to a folder that the image has as well", async () => {
    await deploy();
    write({ "/app/settings.json": { inImage: true }, "/app/uploads/a.txt": "x" });
    expect(await deploy()).toContain(
      "The image has files of its own in /app: a volume there keeps those as they are now, whatever version comes next",
    );
  });

  it("only names what the next version has nothing mounted for", async () => {
    await deploy();
    write({ "/app/uploads/a.txt": "x", "/app/uploads/deep/b.txt": "x" });
    await addVolume("/app/uploads/deep");
    const log = await deploy();
    expect(log).toContain("starts without them: /app/uploads (1 file, 1 B).");
    expect(log).toContain("it starts with what this service wrote in /app/uploads/deep");

    // The image may have another way there.
    context.docker.imageLinks.set("/web", "/app");
    write({ "/app/photos/a.jpg": "x" });
    await addVolume("/web/photos", "photos");
    const linked = await deploy();
    expect(linked).not.toContain("starts without them");
    expect(linked).toContain("it starts with what this service wrote in /web/photos");
  });

  it("says that the image's data has nothing to keep it, from the first deployment on", async () => {
    context.docker.imageDataFolders.set(IMAGE, ["/data"]);
    expect(await deploy()).toContain("The image keeps its data in /data, where nothing is mounted");
    await addVolume("/data");
    expect(await deploy()).not.toContain("where nothing is mounted");
  });

  it("does without when Docker fails to answer, or takes too long", async () => {
    await deploy();
    write({ "/app/uploads/a.txt": "x" });
    context.docker.failNext("containerWrites");
    expect(await deploy()).not.toContain("where nothing is mounted");

    write({ "/app/uploads/a.txt": "x" });
    let given: AbortSignal | undefined;
    vi.spyOn(context.docker, "containerWrites").mockImplementation((_id, options) => {
      given = options?.signal;
      return new Promise(() => {});
    });
    expect(await deploy()).not.toContain("where nothing is mounted");
    expect(given?.aborted).toBe(true);
  });
});
