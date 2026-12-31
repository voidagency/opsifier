import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ActionEntry, ReleaseEntry, ReleaseList } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DockerDriverError } from "../../../core/docker";
import { ArchiveCutShortError } from "../../../core/docker/archive-filter";
import { call, createTestContext, setupAdmin, TEST_ORIGIN, type TestContext } from "../../../testing/harness";
import { getSetting, putSetting } from "../../system/repo";
import { carryTiming, endAbandonedCopies } from "./carry";

const SERVICE = "/projects/shop/services/web";
const OLD = "shop/web:1";
const NEW = "shop/web:2";
const FILES = "/app/files";

let context: TestContext;
let cookie: string;

beforeEach(async () => {
  carryTiming.resumeAgainMs = 1;
  context = await createTestContext();
  cookie = await setupAdmin(context.app);
  await api("/projects", "POST", { name: "shop" });
  await api("/projects/shop/services", "POST", { name: "web" });
  await deployed(OLD);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await context.close();
});

function api<T = unknown>(path: string, method = "GET", body?: unknown) {
  return call<T>(context.app, `/api/v1${path}`, { method, body, cookie, origin: TEST_ORIGIN });
}

async function ended(accepted: {
  status: number;
  body: ActionEntry;
}): Promise<ActionEntry & { log: string }> {
  expect(accepted.status).toBe(202);
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    const { body } = await api<ActionEntry & { log: string }>(`/actions/${accepted.body.id}`);
    if (body.status !== "queued" && body.status !== "running") {
      return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  throw new Error("The action did not finish");
}

const deploy = async () => ended(await api<ActionEntry>(`${SERVICE}/deploy`, "POST"));

async function deployed(image: string) {
  expect((await api(`${SERVICE}/source`, "PUT", { image })).status).toBe(200);
  const action = await deploy();
  expect(action.status, action.log).toBe("succeeded");
  return action;
}

const addVolume = async (mountPath = FILES, name = "files") =>
  expect((await api(`${SERVICE}/storage/mounts`, "POST", { type: "volume", name, mountPath })).status).toBe(
    201,
  );

const container = () => context.docker.containersOf("shop_web")[0] as string;
const spec = async () => (await context.docker.inspectService("shop_web"))?.spec;
const mountPaths = async () =>
  (await spec())?.TaskTemplate.ContainerSpec.Mounts?.map(({ Target }) => Target) ?? [];
const folder = (name = "files") => join(context.deps.config.dataDir, "projects/shop/web/volumes", name);
const inVolume = (name = "files"): Record<string, string> =>
  Object.fromEntries(
    readdirSync(folder(name), { recursive: true, encoding: "utf8" })
      .filter((path) => statSync(join(folder(name), path)).isFile())
      .sort()
      .map((path) => [path, readFileSync(join(folder(name), path), "utf8")]),
  );
const underWay = () => getSetting(context.deps.db, "volumes_being_filled");
const noted = (id: string, name = "files") => ({
  shop_web: { container: id, volumes: [{ name: `shop_web_${name}`, directory: folder(name) }] },
});
const replicas = async (count: number) => {
  const { body } = await api<{ deploy: Record<string, unknown> }>(`${SERVICE}/advanced`);
  await api(`${SERVICE}/advanced/deploy`, "PUT", { ...body.deploy, replicas: count });
  await deployed(OLD);
  return context.docker.containersOf("shop_web");
};

/** Every task of the new image fails to start. */
const failNew = () => {
  context.docker.taskFailure = (failing) =>
    failing.TaskTemplate.ContainerSpec.Image === OLD_PINNED() ? null : "task: non-zero exit (1)";
};
let OLD_PINNED: () => string;
beforeEach(async () => {
  const pinned = (await spec())?.TaskTemplate.ContainerSpec.Image as string;
  OLD_PINNED = () => pinned;
});

describe("a volume added to a service that runs", () => {
  it("starts with what the image has there, and what the service wrote", async () => {
    context.docker.imageFiles.set(NEW, { [`${FILES}/.keep`]: "", "/app/server.js": "new" });
    context.docker.writeInContainer(container(), `${FILES}/2026/a.txt`, "a");
    context.docker.writeInContainer(container(), "/app/elsewhere.txt", "b");
    const writer = container();
    const updates = vi.spyOn(context.docker, "updateService");
    await addVolume();

    const { log } = await deployed(NEW);
    const next = container();

    expect(inVolume()).toEqual({ ".keep": "", "2026/a.txt": "a" });
    expect(statSync(folder()).mode & 0o777).toBe(0o777);
    expect(await mountPaths()).toEqual([FILES]);
    expect(log).toContain(
      "Volume shop_web_files is new: it starts with what this service wrote in /app/files",
    );
    expect(log).toContain("Copied 1 file (1 B) of /app/files");
    expect(log).toMatch(
      /held still for \d+\.\d s to copy them, and is until it is stopped: all it had written by then is there/,
    );
    expect(log).toContain(`What it writes as it ends stays in the container ${writer.slice(0, 12)}`);
    // Nothing is written there by the one that goes once the next one runs. It is as before from then on.
    expect(updates.mock.calls.map(([, { UpdateConfig }]) => UpdateConfig?.Order)).toEqual([
      "stop-first",
      "start-first",
    ]);
    expect(container()).toBe(next);
    expect(context.docker.everHeld).toEqual([writer]);
    expect(context.docker.held.size).toBe(0);
    expect(underWay()).toEqual({});
  });

  it("has what was written while the copy was made, and nothing is written past it", async () => {
    context.docker.writeInContainer(container(), `${FILES}/a.txt`, "a");
    const writer = container();
    let copies = 0;
    context.docker.whileFilling = () => {
      copies += 1;
      if (copies === 1) {
        context.docker.writeInContainer(writer, `${FILES}/a.txt`, "changed");
        context.docker.writeInContainer(writer, `${FILES}/late.txt`, "late");
      } else {
        expect([...context.docker.held]).toEqual([writer]);
      }
    };
    const { updateService } = context.docker;
    const switched = vi.spyOn(context.docker, "updateService").mockImplementationOnce((...args) => {
      // Up to there, a panel that dies leaves both behind.
      expect([...context.docker.held]).toEqual([writer]);
      expect(underWay()).toEqual(noted(writer));
      return updateService.apply(context.docker, args);
    });
    const resumed = vi.spyOn(context.docker, "resumeContainer");
    await addVolume();

    await deployed(NEW);

    expect(copies).toBe(2);
    expect(switched).toHaveBeenCalled();
    // Docker does it as it ends it. Any sooner, it would write where nobody looks any more.
    expect(resumed).not.toHaveBeenCalled();
    expect(inVolume()).toEqual({ "a.txt": "changed", "late.txt": "late" });
  });

  it("is not filled when the service wrote nothing there, nor when it has files", async () => {
    context.docker.writeInContainer(container(), "/app/other/a.txt", "a");
    await addVolume();
    const first = await deployed(NEW);
    expect(first.log).toContain(
      "Volume shop_web_files is new: it starts with what the image has in /app/files, where this service wrote nothing",
    );
    expect(readdirSync(folder())).toEqual([]);
    expect((await spec())?.UpdateConfig?.Order).toBe("start-first");

    context.docker.writeInContainer(container(), "/app/uploads/a.txt", "a");
    await addVolume("/app/uploads", "uploads");
    mkdirSync(folder("uploads"), { recursive: true });
    writeFileSync(join(folder("uploads"), "from-before.txt"), "kept");
    const second = await deployed(NEW);
    expect(second.log).toContain("Volume shop_web_uploads has files already");
    expect(inVolume("uploads")).toEqual({ "from-before.txt": "kept" });
    expect(context.docker.everHeld).toEqual([]);
  });

  it("is given to the versions kept from before, which can be gone back to", async () => {
    await deployed(NEW);
    context.docker.writeInContainer(container(), `${FILES}/a.txt`, "a");
    await addVolume();
    const { log } = await deployed(NEW);
    expect(log).toContain("The 2 versions kept from before have this volume too");

    const { items } = (await api<ReleaseList>(`${SERVICE}/releases`)).body;
    expect(items.map(({ number, refusal }: ReleaseEntry) => [number, refusal])).toEqual([
      [3, "active"],
      [2, null],
      [1, null],
    ]);
    const back = await ended(
      await api<ActionEntry>(`${SERVICE}/releases/1/rollback`, "POST", { confirm: "web" }),
    );
    expect(back.status, back.log).toBe("succeeded");
    expect(await mountPaths()).toEqual([FILES]);
    expect(inVolume()).toEqual({ "a.txt": "a" });
  });

  it("leaves everything as it was when it can't be filled", async () => {
    context.docker.writeInContainer(container(), `${FILES}/a.txt`, "a");
    const writer = container();
    await addVolume();
    context.docker.whileFilling = () => {
      writeFileSync(join(folder(), "half.txt"), "half");
      context.docker.failNext("copyIntoVolume", new Error("no space left on device"));
    };

    const action = await deploy();

    expect(action.status).toBe("failed");
    expect(action.error).toContain("so nothing was replaced: no space left on device");
    expect(container()).toBe(writer);
    expect(readdirSync(folder())).toEqual([]);
    expect(underWay()).toEqual({});
  });

  it("stays as the failed version left it for the one that is put back, and says who has the files as they were", async () => {
    context.docker.imageFiles.set(NEW, { [`${FILES}/image.txt`]: "new" });
    context.docker.writeInContainer(container(), `${FILES}/a.txt`, "a");
    const writer = container();
    await addVolume();
    await api(`${SERVICE}/source`, "PUT", { image: NEW });
    failNew();
    let copies = 0;
    context.docker.whileFilling = () => {
      copies += 1;
    };

    const action = await deploy();

    expect(action.status).toBe("failed");
    expect(action.error).toContain("The previous version is running again");
    expect(action.log).toContain(
      `The container ${writer.slice(0, 12)} has the files as they were before, until the server is next cleaned up`,
    );
    // It is never emptied from there on: nothing says that it could be filled again.
    expect(copies).toBe(2);
    expect(inVolume()).toEqual({ "a.txt": "a", "image.txt": "new" });
    expect(await mountPaths()).toEqual([FILES]);
    expect((await spec())?.TaskTemplate.ContainerSpec.Image).toBe(OLD_PINNED());
    expect((await spec())?.UpdateConfig?.Order).toBe("start-first");
    expect(context.docker.held.size).toBe(0);
    expect(underWay()).toEqual({});
  });

  it("is empty again when the version that runs never went", async () => {
    context.docker.writeInContainer(container(), `${FILES}/a.txt`, "a");
    const writer = container();
    await addVolume();
    context.docker.failNext("updateService", new Error("the update was refused"));
    // One bad moment of Docker must not leave a site held still.
    context.docker.failNext("resumeContainer", new Error("no answer"));

    const action = await deploy();

    expect(action.status).toBe("failed");
    expect(container()).toBe(writer);
    expect(context.docker.held.size).toBe(0);
    expect(readdirSync(folder())).toEqual([]);
    expect(underWay()).toEqual({});

    context.docker.writeInContainer(writer, `${FILES}/b.txt`, "b");
    await deployed(NEW);
    expect(inVolume()).toEqual({ "a.txt": "a", "b.txt": "b" });
  });

  it("doesn't leave the service held still when Docker says nothing for a while", async () => {
    context.docker.writeInContainer(container(), `${FILES}/a.txt`, "a");
    const writer = container();
    await addVolume();
    context.docker.failNext("updateService", new Error("no answer"));
    const { inspectService } = context.docker;
    const silent = vi
      .spyOn(context.docker, "inspectService")
      .mockImplementation((name) =>
        context.docker.held.size > 0
          ? Promise.reject(new Error("still no answer"))
          : inspectService.call(context.docker, name),
      );

    const action = await deploy();
    silent.mockRestore();

    expect(action.log).toContain("Could not put the previous version back: still no answer");
    expect(container()).toBe(writer);
    expect(context.docker.held.size).toBe(0);

    // The next one starts from what it has by then.
    context.docker.writeInContainer(writer, `${FILES}/b.txt`, "b");
    await deployed(NEW);
    expect(inVolume()).toEqual({ "a.txt": "a", "b.txt": "b" });
    expect(underWay()).toEqual({});
  });

  it("is not given to the versions kept from before by an update that was refused", async () => {
    context.docker.writeInContainer(container(), `${FILES}/a.txt`, "a");
    await addVolume();
    context.docker.failNext("updateService", new Error("the update was refused"));
    expect((await deploy()).status).toBe("failed");

    await api(`${SERVICE}/storage/mounts/0`, "DELETE");
    await deployed(NEW);
    const back = await ended(
      await api<ActionEntry>(`${SERVICE}/releases/1/rollback`, "POST", { confirm: "web" }),
    );
    expect(back.status, back.log).toBe("succeeded");
    expect(await mountPaths()).toEqual([]);
  });

  it("is empty again, and the service goes on, when anything fails before the switch", async () => {
    context.docker.writeInContainer(container(), `${FILES}/a.txt`, "a");
    const writer = container();
    await addVolume();
    const { listTasks } = context.docker;
    vi.spyOn(context.docker, "listTasks").mockImplementation((options) =>
      context.docker.held.size > 0
        ? Promise.reject(new Error("no answer"))
        : listTasks.call(context.docker, options),
    );

    const action = await deploy();

    expect(action.error).toContain("no answer");
    expect(container()).toBe(writer);
    expect(context.docker.held.size).toBe(0);
    expect(readdirSync(folder())).toEqual([]);
    expect(underWay()).toEqual({});
  });

  it("never starts empty because Docker didn't say what runs", async () => {
    context.docker.writeInContainer(container(), `${FILES}/a.txt`, "a");
    const writer = container();
    await addVolume();
    // Whoever looks beforehand does without an answer.
    const tasks = vi
      .spyOn(context.docker, "listTasks")
      .mockRejectedValueOnce(new Error("no answer"))
      .mockRejectedValueOnce(new Error("no answer"));
    const refused = await deploy();
    expect(refused.status).toBe("failed");
    expect(refused.error).toContain("no answer");
    tasks.mockRestore();
    expect(container()).toBe(writer);

    const writes = vi.spyOn(context.docker, "containerWrites").mockRejectedValue(new Error("not now"));
    expect((await deploy()).error).toContain("not now");
    expect(container()).toBe(writer);
    writes.mockRestore();

    await deployed(NEW);
    expect(inVolume()).toEqual({ "a.txt": "a" });
  });

  it("says that nothing was copied where Docker can't tell what a container wrote", async () => {
    context.docker.writeInContainer(container(), `${FILES}/a.txt`, "a");
    await addVolume();
    vi.spyOn(context.docker, "containerWrites").mockRejectedValue(
      new DockerDriverError("not implemented", 501),
    );
    const { log } = await deployed(NEW);
    expect(log).toContain("so nothing of this service goes to its new volumes, at /app/files");
  });

  it("takes the files of a container whose health check goes on", async () => {
    context.docker.writeInContainer(container(), `${FILES}/a.txt`, "a");
    await addVolume();
    const { listTasks } = context.docker;
    const old = container();
    vi.spyOn(context.docker, "listTasks").mockImplementation(async (options) =>
      (await listTasks.call(context.docker, options)).map((task) =>
        task.containerId === old && task.state === "running" ? { ...task, state: "starting" } : task,
      ),
    );
    await deployed(NEW);
    expect(inVolume()).toEqual({ "a.txt": "a" });
  });

  it("goes on when a file gets shorter while Docker reads it, which can't happen once nothing writes", async () => {
    context.docker.writeInContainer(container(), `${FILES}/a.txt`, "a");
    await addVolume();
    context.docker.whileFilling = () => {
      if (context.docker.held.size === 0) {
        context.docker.failNext("copyIntoVolume", new ArchiveCutShortError("it stopped"));
      }
    };
    const { log } = await deployed(NEW);
    expect(log).toContain("The service was held still for");
    expect(inVolume()).toEqual({ "a.txt": "a" });
  });

  it("has what was written there through a link of the image, beside what its other mounts hold", async () => {
    context.docker.imageLinks.set("/app", "/srv/app");
    context.docker.imageDataFolders.set(OLD, ["/app/files/data"]);
    context.docker.imageFiles.set(NEW, { [`${FILES}/image.txt`]: "new" });
    await addVolume("/app/files/kept", "kept");
    await deployed(OLD);
    const old = container();
    for (const name of ["a.txt", "data/b.txt", "kept/c.txt"]) {
      context.docker.writeInContainer(old, `/srv/app/files/${name}`, "x");
    }
    await api(`${SERVICE}/storage/mounts/0`, "DELETE");
    await addVolume();
    await addVolume("/app/files/data", "data");

    const { log } = await deployed(NEW);

    expect(log).toContain("it starts with what this service wrote in /app/files");
    expect(inVolume()).toEqual({ "a.txt": "x", "image.txt": "new" });
    expect(inVolume("data")).toEqual({ "b.txt": "x" });
  });

  it("is not put above a folder that the image keeps apart, which it would not hold", async () => {
    context.docker.imageDataFolders.set(NEW, [`${FILES}/data`]);
    context.docker.writeInContainer(container(), `${FILES}/data/a.txt`, "a");
    context.docker.writeInContainer(container(), "/app/other/a.txt", "a");
    const writer = container();
    await addVolume();
    await api(`${SERVICE}/source`, "PUT", { image: NEW });

    const { error, log } = await deploy();

    expect(error).toContain("so nothing was replaced. Put the volume at /app/files/data instead.");
    expect(log).toContain("what is mounted at /app/files doesn't hold it");
    expect(container()).toBe(writer);
    expect(readdirSync(folder())).toEqual([]);
    expect(context.docker.everHeld).toEqual([]);

    // Nothing is lost by one above a folder where there is nothing.
    await addVolume("/app/other", "other");
    context.docker.imageDataFolders.set(NEW, ["/app/other/data"]);
    await deployed(NEW);
    expect(inVolume("other")).toEqual({ "a.txt": "a" });
  });

  it("is filled from one folder when it is mounted at two, and says so", async () => {
    context.docker.writeInContainer(container(), `${FILES}/a.txt`, "a");
    context.docker.writeInContainer(container(), "/app/more/b.txt", "b");
    await addVolume();
    await addVolume("/app/more");
    const { log } = await deployed(NEW);
    expect(log).toContain(
      "Volume shop_web_files has those of /app/files: what this service wrote in /app/more is not added to them",
    );
    expect(inVolume()).toEqual({ "a.txt": "a" });
  });

  it("says what becomes of what is on another mount, and of a service that is stopped", async () => {
    await addVolume("/app", "all");
    await deployed(OLD);
    await addVolume();
    const { log } = await deployed(NEW);
    expect(log).toContain(
      "it starts with what the image has in /app/files. What is there now stays on the mount that holds it",
    );

    await ended(await api<ActionEntry>(`${SERVICE}/stop`, "POST", {}));
    await addVolume("/var/more", "more");
    expect((await deploy()).log).toContain("in /var/more, since no container of this service runs");
  });

  it("is filled all the same where Docker can't hold a container still", async () => {
    context.docker.writeInContainer(container(), `${FILES}/a.txt`, "a");
    await addVolume();
    context.docker.failNext("pauseContainer", new Error("no freezer here"));

    const { log } = await deployed(NEW);

    expect(log).toContain("Could not copy it with the service held still: no freezer here");
    expect(log).toContain("what it wrote during the copy may be missing");
    expect(inVolume()).toEqual({ "a.txt": "a" });
  });

  it("doesn't hold a site still for a copy that takes long", async () => {
    context.docker.writeInContainer(container(), `${FILES}/a.txt`, "a");
    await addVolume();
    context.docker.whileFilling = () => context.advance(21_000);

    const { log } = await deployed(NEW);

    expect(context.docker.everHeld).toEqual([]);
    expect(log).toContain("what it wrote during the copy may be missing");
    expect(inVolume()).toEqual({ "a.txt": "a" });
  });

  it("holds it still all the same when there is a database among the files, whichever program has it", async () => {
    context.docker.writeInContainer(container(), `${FILES}/Thumbs.db`, "x");
    const writer = container();
    await addVolume();
    context.docker.whileFilling = () => context.advance(90_000);
    expect((await deployed(NEW)).log).toContain("what it wrote during the copy may be missing");
    expect(context.docker.everHeld).toEqual([]);

    for (const [index, name] of ["app.sqlite3", "app.db-wal", "store/LOCK"].entries()) {
      const path = `/app/data${index}`;
      const holder = container();
      context.docker.writeInContainer(holder, `${path}/${name}`, "x");
      await addVolume(path, `data${index}`);
      const { log } = await deployed(NEW);
      expect(log, name).toContain("held still while they are copied again, for about 90 s");
      expect(log, name).toContain("The service was held still for 90.0 s");
      expect(context.docker.everHeld.at(-1), name).toBe(holder);
    }
    expect(context.docker.everHeld).not.toContain(writer);
  });

  it("holds a database server still for as long as it takes, or doesn't replace it", async () => {
    const DATABASE = "/var/lib/mysql";
    context.docker.writeInContainer(container(), `${DATABASE}/ibdata1`, "data");
    const writer = container();
    await addVolume(DATABASE, "data");
    context.docker.failNext("pauseContainer", new Error("no freezer here"));
    const refused = await deploy();
    expect(refused.error).toContain("so nothing was replaced: no freezer here");
    expect(container()).toBe(writer);

    context.docker.whileFilling = () => {
      expect([...context.docker.held]).toEqual([writer]);
      context.advance(300_000);
    };
    const { log } = await deployed(NEW);
    expect(log).toContain("The service was held still for 300.0 s");
    expect(context.docker.everHeld).toEqual([writer]);
    expect(inVolume("data")).toEqual({ ibdata1: "data" });
  });

  it("takes the files of one container when several run, says so, and lets it go on until its turn", async () => {
    const all = await replicas(2);
    for (const id of all) {
      context.docker.writeInContainer(id, `${FILES}/${id}.txt`, id);
    }
    await addVolume();
    const updated = vi.spyOn(context.docker, "updateService");
    const resumed = vi.spyOn(context.docker, "resumeContainer");

    const { log } = await deployed(NEW);

    expect(log).toContain("2 containers of it run, each with its own files");
    expect(context.docker.everHeld).toEqual([all[0]]);
    // Docker may replace the other one first.
    expect(resumed.mock.calls).toEqual([[all[0]]]);
    expect(resumed.mock.invocationCallOrder[0]).toBeGreaterThan(
      updated.mock.invocationCallOrder[0] as number,
    );
    expect(inVolume()).toEqual({ [`${all[0]}.txt`]: all[0] });
  });

  it("takes them from the one that has some there", async () => {
    const [, older] = await replicas(2);
    context.docker.writeInContainer(older as string, `${FILES}/a.txt`, "a");
    await addVolume();
    const { log } = await deployed(NEW);
    expect(log).toContain(`Those of ${older?.slice(0, 12)} are taken`);
    expect(inVolume()).toEqual({ "a.txt": "a" });
  });

  it("leaves the service as it was when the deployment is cancelled meanwhile", async () => {
    context.docker.writeInContainer(container(), `${FILES}/a.txt`, "a");
    const writer = container();
    await addVolume();
    let release: () => void = () => {};
    const reached = new Promise<void>((resolve) => {
      context.docker.whileFilling = () => {
        resolve();
        return new Promise<void>((go) => {
          release = go;
        });
      };
    });
    const accepted = await api<ActionEntry>(`${SERVICE}/deploy`, "POST");
    await reached;
    await api(`/actions/${accepted.body.id}/cancel`, "POST");
    release();

    expect((await ended(accepted)).status).toBe("cancelled");
    expect(container()).toBe(writer);
    expect(readdirSync(folder())).toEqual([]);
    expect(context.docker.held.size).toBe(0);
  });
});

describe("a panel that died while a volume was being filled", () => {
  const left = (id: string) => {
    writeFileSync(join(folder(), "half.txt"), "half");
    putSetting(context.deps.db, "volumes_being_filled", noted(id), new Date());
  };
  /** As it was before the volume was added: it is made, and nothing has it. */
  const withoutIt = async () => {
    const swarm = (await spec()) as NonNullable<Awaited<ReturnType<typeof spec>>>;
    const { TaskTemplate } = swarm;
    await context.docker.updateService("shop_web", {
      ...swarm,
      TaskTemplate: { ...TaskTemplate, ContainerSpec: { ...TaskTemplate.ContainerSpec, Mounts: [] } },
    });
    await vi.waitFor(() => expect(context.docker.containersOf("shop_web")).toHaveLength(1));
  };

  beforeEach(async () => {
    await addVolume();
    await deployed(OLD);
    await withoutIt();
  });

  it("lets the service go on as it starts again, and takes back the half that was copied", async () => {
    await context.docker.pauseContainer(container());
    left(container());

    await endAbandonedCopies(context.deps);

    expect(context.docker.held.size).toBe(0);
    expect(readdirSync(folder())).toEqual([]);
    expect(underWay()).toEqual({});
  });

  it("leaves what was copied from a container that is gone: there is nothing else left of it", async () => {
    left("gone");
    await endAbandonedCopies(context.deps);
    expect(existsSync(join(folder(), "half.txt"))).toBe(true);
    expect(underWay()).toEqual({});
  });

  it("never empties a volume that the service has: Docker took the update after all", async () => {
    await deployed(OLD);
    left(container());
    await endAbandonedCopies(context.deps);
    expect(existsSync(join(folder(), "half.txt"))).toBe(true);
    expect(underWay()).toEqual({});
  });

  it("tries again the next time when Docker doesn't answer, or when the service is deployed", async () => {
    await context.docker.pauseContainer(container());
    left(container());
    const note = underWay();
    const resuming = vi.spyOn(context.docker, "resumeContainer").mockRejectedValue(new Error("no answer"));
    await endAbandonedCopies(context.deps);
    expect(underWay()).toEqual(note);
    // The panel doesn't open before it is done with this.
    expect(resuming).toHaveBeenCalledTimes(8);
    resuming.mockRestore();

    context.docker.writeInContainer(container(), `${FILES}/a.txt`, "a");
    await deployed(NEW);
    expect(inVolume()).toEqual({ "a.txt": "a" });
    expect(underWay()).toEqual({});
  });

  it("is told of when the service can't be let go", async () => {
    context.docker.writeInContainer(container(), `${FILES}/a.txt`, "a");
    const writer = container();
    context.docker.failNext("updateService", new Error("the update was refused"));
    const resuming = vi.spyOn(context.docker, "resumeContainer").mockRejectedValue(new Error("no answer"));

    const { status, log } = await deploy();

    expect(status).toBe("failed");
    expect(resuming).toHaveBeenCalledTimes(30);
    expect(log).toContain("Could not put this service back as it was: no answer.");
    expect(underWay()).toEqual(noted(writer));
  });
});
