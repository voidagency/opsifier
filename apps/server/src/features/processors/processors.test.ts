import type { ActionEntry, ReleaseList, ServiceDetail } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HelperOptions, ImageContents } from "../../core/docker";
import type { FakeTools, ToolRequest } from "../../core/tools";
import { call, createTestContext, setupAdmin, TEST_ORIGIN, type TestContext } from "../../testing/harness";
import { scriptExec } from "../databases/testing";
import { PROXY_SERVICE } from "../projects/network";
import { findService } from "../services/repo";
import { machineOf, smallestProgram } from "./elf";
import { EMULATOR_IMAGE, emulatorsOf } from "./emulators";
import { otherThan, platformOf, processorName, processorOf } from "./kinds";
import { programMadeFor } from "./program";

describe("the names of a processor", () => {
  it("are read whoever gives them", () => {
    for (const name of ["amd64", "x64", "x86_64", "linux/amd64", "linux/amd64/v3"]) {
      expect(processorOf(name)).toBe("amd64");
    }
    for (const name of ["arm64", "aarch64", "linux/arm64", "linux/arm64/v8"]) {
      expect(processorOf(name)).toBe("arm64");
    }
  });

  it("leave out what no server of a panel has", () => {
    for (const name of [
      "linux/386",
      "linux/arm/v7",
      "arm",
      "riscv64",
      "unknown/unknown",
      "",
      null,
      undefined,
    ]) {
      expect(processorOf(name)).toBeNull();
    }
  });

  it("are the ones people know", () => {
    expect([processorName("amd64"), processorName("arm64")]).toEqual(["x86_64", "arm64"]);
    expect(platformOf("arm64")).toBe("linux/arm64");
    expect([otherThan("amd64"), otherThan("arm64")]).toEqual(["arm64", "amd64"]);
  });
});

describe("what a program is made for", () => {
  it("is read from how it begins", () => {
    expect(machineOf(smallestProgram("amd64"))).toBe("amd64");
    expect(machineOf(smallestProgram("arm64"))).toBe("arm64");
    const riscv = Buffer.from(smallestProgram("amd64"));
    riscv.writeUInt16LE(243, 18);
    expect(machineOf(riscv)).toBe("other");
    // One of the other byte order has it the other way round.
    const s390 = Buffer.from(smallestProgram("amd64"));
    s390.writeUInt8(2, 5);
    s390.writeUInt16BE(22, 18);
    expect(machineOf(s390)).toBe("other");
  });

  it("is not told of what is no program", () => {
    expect(machineOf(Buffer.from("#!/bin/sh\necho hello, this is a script\n"))).toBeNull();
    expect(machineOf(Buffer.alloc(0))).toBeNull();
    expect(machineOf(smallestProgram("arm64").subarray(0, 19))).toBeNull();
  });
});

describe("what an image starts", () => {
  const AMD = smallestProgram("amd64");
  const ARM = smallestProgram("arm64");

  /** An image with these files, which starts this. */
  function image(
    argv: string[],
    files: Record<string, Buffer | string>,
    { env = [], directory = "/" }: Partial<Pick<ImageContents, "env" | "directory">> = {},
  ): ImageContents & { asked: string[] } {
    const asked: string[] = [];
    return {
      argv,
      env,
      directory,
      asked,
      head: async (path, bytes) => {
        asked.push(path);
        const file = files[path];
        return file === undefined ? null : Buffer.from(file).subarray(0, bytes);
      },
    };
  }

  it("is found by its path, from the folder it starts in, or along PATH", async () => {
    expect(await programMadeFor(image(["/bin/server"], { "/bin/server": ARM }))).toBe("arm64");
    expect(
      await programMadeFor(
        image(["./server", "--port", "80"], { "/app/server": ARM }, { directory: "/app" }),
      ),
    ).toBe("arm64");
    const along = image(["nginx"], { "/opt/bin/nginx": AMD }, { env: ["A=1", "PATH=/missing::/opt/bin"] });
    expect(await programMadeFor(along)).toBe("amd64");
    expect(along.asked).toEqual(["/missing/nginx", "/opt/bin/nginx"]);
    // The usual folders when the image has none of its own.
    expect(await programMadeFor(image(["nginx"], { "/usr/sbin/nginx": ARM }))).toBe("arm64");
  });

  it("is whatever reads it when it is a script, through scripts read by scripts", async () => {
    const files = {
      "/docker-entrypoint.sh": "#!/bin/sh\nexec nginx\n",
      "/bin/sh": ARM,
      "/usr/local/bin/tool": "#! /usr/bin/env node\n",
      "/usr/bin/env": AMD,
      "/outer": "#!/inner -x\n",
      "/inner": "#!/bin/sh\n",
    };
    expect(await programMadeFor(image(["/docker-entrypoint.sh", "nginx"], files))).toBe("arm64");
    expect(await programMadeFor(image(["tool"], files))).toBe("amd64");
    expect(await programMadeFor(image(["/outer"], files))).toBe("arm64");
  });

  it("is not told when nothing says it", async () => {
    expect(await programMadeFor(image([], {}))).toBeNull();
    expect(await programMadeFor(image(["/gone"], {}))).toBeNull();
    expect(await programMadeFor(image(["/notes"], { "/notes": "just words" }))).toBeNull();
    // A script that reads itself would never end.
    const loop = image(["/loop"], { "/loop": "#!/loop\n" });
    expect(await programMadeFor(loop)).toBeNull();
    expect(loop.asked.length).toBeLessThan(10);
  });
});

describe("on a server", () => {
  let context: TestContext;
  let cookie: string;

  const ARM_ONLY = "example/arm-only:1";
  const SERVICE = "/projects/shop/services/web";

  function api<T = unknown>(path: string, method = "GET", body?: unknown) {
    return call<T>(context.app, `/api/v1${path}`, { method, body, cookie, origin: TEST_ORIGIN });
  }

  async function finished(id: string): Promise<ActionEntry & { log: string }> {
    for (let attempt = 0; attempt < 2000; attempt += 1) {
      const { body } = await api<ActionEntry & { log: string }>(`/actions/${id}`);
      if (body.status !== "queued" && body.status !== "running") {
        return body;
      }
      await new Promise((resolve) => setTimeout(resolve, 3));
    }
    throw new Error("The action did not finish");
  }

  async function run(path: string, body?: unknown) {
    const accepted = await api<ActionEntry>(`${SERVICE}/${path}`, "POST", body);
    expect(accepted.status).toBe(202);
    return finished(accepted.body.id);
  }

  const setImage = (image: string) => api(`${SERVICE}/source`, "PUT", { image });
  const detail = async () => (await api<ServiceDetail>(SERVICE)).body;
  const running = async () =>
    (await context.docker.inspectService("shop_web"))?.spec.TaskTemplate.ContainerSpec;
  const installs = () =>
    context.docker.helpers.filter(({ image }) => image === EMULATOR_IMAGE).map(({ command }) => command);
  /** Answers as a kernel that takes no emulator does. */
  const refuseEmulators = (because = "installing: arm64 cannot register: operation not permitted") => {
    emulatorsOf(context.deps).runs = async (processor) => processor === "amd64";
    context.docker.helperResult = () => ({ exitCode: 0, stdout: "{}", stderr: `${because}\n` });
  };

  beforeEach(async () => {
    context = await createTestContext();
    cookie = await setupAdmin(context.app);
    context.docker.publishFor(ARM_ONLY, ["linux/arm64"]);
    await api("/projects", "POST", { name: "shop" });
    await api("/projects/shop/services", "POST", { name: "web" });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await context.close();
  });

  it("runs an image made for both as it is, with no emulator", async () => {
    await setImage("nginx:1.27");
    const action = await run("deploy");
    expect(action.status).toBe("succeeded");
    expect(action.log).not.toMatch(/processor|emulator/i);
    expect(installs()).toEqual([]);
    expect(await detail()).toMatchObject({ status: "running", emulated: null });
  });

  it("gives itself an emulator for an image that only exists for another processor, once for all", async () => {
    const pull = vi.spyOn(context.docker, "pullImage");
    await setImage(ARM_ONLY);
    const action = await run("deploy");
    expect(action.status).toBe("succeeded");
    expect(pull.mock.calls.map(([ref, options]) => [ref, options?.platform])).toEqual([
      [ARM_ONLY, undefined],
      [ARM_ONLY, "linux/arm64"],
    ]);
    expect(action.log).toContain(`${ARM_ONLY} is not made for x86_64 processors, which this server has.`);
    expect(action.log).toContain("Installing an emulator for arm64 programs on this server");
    expect(action.log).toContain("It runs here through an emulator, more slowly.");
    expect(installs()).toEqual([["/usr/bin/binfmt", "--install", "arm64"]]);
    expect(context.docker.helpers.find(({ image }) => image === EMULATOR_IMAGE)).toMatchObject({
      privileged: true,
    } satisfies Partial<HelperOptions>);
    expect(await detail()).toMatchObject({
      status: "running",
      emulated: { madeFor: "arm64", server: "x86_64" },
      pendingChanges: false,
    });

    expect((await run("deploy")).status).toBe("succeeded");
    expect(installs()).toHaveLength(1);

    // Back to one made for this server: nothing is said of it any more.
    await setImage("nginx:1.27");
    expect((await run("deploy")).status).toBe("succeeded");
    expect((await detail()).emulated).toBeNull();
  });

  it("gives what runs through an emulator longer to answer, since it starts more slowly", async () => {
    await context.docker.createService({
      Name: PROXY_SERVICE,
      TaskTemplate: { ContainerSpec: { Image: "traefik:3" } },
    });
    // Twice what a program made for this server is given.
    Object.assign(context.deps.rollout, { stableMs: 60 });
    let first: number | undefined;
    scriptExec(context, () => {
      first ??= performance.now();
      const isUp = performance.now() - first > 120;
      return { exitCode: 0, output: isUp ? "opsifier-ok\n" : "opsifier-silent\n" };
    });
    await setImage(ARM_ONLY);
    const action = await run("deploy");
    expect(action.log).toContain("Nothing answers on port 80 yet. It starts more slowly through an emulator");
    expect(action.log).toContain("Answering on port 80");
    expect((await detail()).answering).toBe(true);
  });

  it("believes the program rather than the image that holds it", async () => {
    context.docker.programs.set("example/repacked:1", "arm64");
    await setImage("example/repacked:1");
    const action = await run("deploy");
    expect(action.status).toBe("succeeded");
    expect(action.log).toContain(
      "This image is made for arm64 processors, and this server has an x86_64 one",
    );
    expect(installs()).toHaveLength(1);
    expect((await detail()).emulated).toEqual({ madeFor: "arm64", server: "x86_64" });
  });

  it("leaves alone what is made for neither of the two kinds, and what can't be looked at", async () => {
    context.docker.programs.set("example/mainframe:1", "s390x");
    await setImage("example/mainframe:1");
    expect((await run("deploy")).status).toBe("succeeded");

    vi.spyOn(context.docker, "readImage").mockRejectedValue(new Error("the store is busy"));
    await setImage("nginx:1.27");
    expect((await run("deploy")).status).toBe("succeeded");
    expect(installs()).toEqual([]);
    expect((await detail()).emulated).toBeNull();
  });

  it("replaces nothing when it can't be given an emulator, and says what to do", async () => {
    await setImage("nginx:1.27");
    expect((await run("deploy")).status).toBe("succeeded");
    const before = await running();
    refuseEmulators();

    await setImage(ARM_ONLY);
    const action = await run("deploy");
    expect(action.status).toBe("failed");
    expect(action.error).toBe(
      "The program in this image is made for arm64 processors, and can't run here. This server could not be given an emulator for arm64 programs: installing: arm64 cannot register: operation not permitted. Nothing was replaced. Use an image made for x86_64, or deploy the service from its code.",
    );
    expect((await running())?.Image).toBe(before?.Image);
    expect(await detail()).toMatchObject({ status: "running", emulated: null });
  });

  it("says that an image made for neither is made for neither", async () => {
    context.docker.publishFor("example/neither:1", ["linux/s390x"]);
    await setImage("example/neither:1");
    const action = await run("deploy");
    expect(action.status).toBe("failed");
    expect(action.error).toContain(
      "The image example/neither:1 is not made for this server's processor (linux/amd64).",
    );
    expect(installs()).toEqual([]);
  });

  it("puts the emulator back before a service starts, restarts or goes back to a version that needs it", async () => {
    await setImage(ARM_ONLY);
    expect((await run("deploy")).status).toBe("succeeded");
    await setImage("nginx:1.27");
    expect((await run("deploy")).status).toBe("succeeded");
    const { items } = (await api<ReleaseList>(`${SERVICE}/releases`)).body;
    const first = items.at(-1)?.number;

    // As after a restart of the server: the kernel has forgotten its emulators.
    const emulators = emulatorsOf(context.deps);
    const known = new Set<string>(["amd64"]);
    const { install } = emulators;
    emulators.runs = async (processor) => known.has(processor);
    emulators.install = async (processor, signal) => {
      known.add(processor);
      return install(processor, signal);
    };

    expect((await run(`releases/${first}/rollback`, { confirm: "web" })).status).toBe("succeeded");
    expect(installs()).toHaveLength(2);
    expect((await detail()).emulated).toEqual({ madeFor: "arm64", server: "x86_64" });

    known.delete("arm64");
    expect((await run("restart")).status).toBe("succeeded");
    expect(installs()).toHaveLength(3);

    expect((await run("stop")).status).toBe("succeeded");
    known.delete("arm64");
    expect((await run("start")).status).toBe("succeeded");
    expect(installs()).toHaveLength(4);
  });

  it("puts back by itself what the server has lost, for as long as a service needs it", async () => {
    await setImage(ARM_ONLY);
    expect((await run("deploy")).status).toBe("succeeded");
    expect(findService(context.deps.db, "shop", "web")?.deployed?.madeFor).toBe("arm64");

    const next = await context.restart();
    await vi.waitFor(() => expect(installs()).toHaveLength(2));
    expect(await emulatorsOf(next.deps).runs("arm64")).toBe(true);

    await setImage("nginx:1.27");
    expect((await run("deploy")).status).toBe("succeeded");
    await context.restart();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(installs()).toHaveLength(2);
  });

  it("installs an emulator once for all who ask at the same time", async () => {
    const emulators = emulatorsOf(context.deps);
    const lines: string[] = [];
    const told = { log: (line: string) => lines.push(line) };
    await Promise.all([1, 2, 3].map(() => emulators.prepare("arm64", told)));
    expect(installs()).toHaveLength(1);
    await emulators.prepare("arm64", told);
    expect(lines).toHaveLength(3);
  });

  it("does not hold against an image that nothing can be tried on this server", async () => {
    const emulators = emulatorsOf(context.deps);
    emulators.runs = async (processor) => (processor === "amd64" ? true : null);
    await setImage(ARM_ONLY);
    expect((await run("deploy")).status).toBe("succeeded");
    expect(installs()).toHaveLength(1);
    // Nor is it installed again and again for want of knowing.
    await emulators.look();
    expect(installs()).toHaveLength(1);
  });

  describe("building from code", () => {
    const tools = () => context.deps.tools as FakeTools;
    const isBuild = ({ command, args }: ToolRequest) =>
      command === "docker" && args[0] === "buildx" && args[1] === "build";
    const builds = () => tools().calls.filter(isBuild);
    const platforms = () => builds().map(({ args }) => args.find((arg) => arg.startsWith("--platform=")));
    /** The first build ends like this. The others are simulated as usual. */
    const failOnce = (...tail: string[]) => {
      let failed = false;
      tools().handler = (request) => {
        if (failed || !isBuild(request)) {
          return undefined;
        }
        failed = true;
        return { exitCode: 1, tail };
      };
    };
    const saveDockerfile = (dockerfile: string) =>
      api(`${SERVICE}/source`, "PUT", { type: "dockerfile", dockerfile });
    const NO_MATCH =
      "ERROR: failed to solve: example/arm-only:1: failed to resolve source metadata: no match for platform in manifest: not found";

    it("builds for the server's own processor, whatever built it before", async () => {
      await saveDockerfile("FROM busybox:1.36\n");
      const action = await run("deploy");
      expect(action.status).toBe("succeeded");
      expect(platforms()).toEqual([undefined]);
      expect(installs()).toEqual([]);
    });

    it("builds for the other processor when that is all its images exist for", async () => {
      failOnce(NO_MATCH);
      await saveDockerfile(`FROM ${ARM_ONLY}\nRUN echo hi\n`);
      const action = await run("deploy");
      expect(action.status).toBe("succeeded");
      expect(platforms()).toEqual([undefined, "--platform=linux/arm64"]);
      expect(action.log).toContain("Trying again with an emulator");
      expect(installs()).toHaveLength(1);
    });

    it("pulls a base pinned by its digest for the same processor as the build", async () => {
      const pinned = `example/arm-only@sha256:${"a".repeat(64)}`;
      context.docker.publishFor(pinned, ["linux/arm64"]);
      const pull = vi.spyOn(context.docker, "pullImage");
      await saveDockerfile(`FROM ${pinned}\n`);
      expect((await run("deploy")).status).toBe("succeeded");
      expect(pull.mock.calls.map(([ref, options]) => [ref, options?.platform])).toEqual([
        [pinned, undefined],
        [pinned, "linux/arm64"],
      ]);
      expect(platforms()).toEqual(["--platform=linux/arm64"]);
    });

    it("tries once more with an emulator when the build ran a program of the other processor", async () => {
      failOnce("#7 0.198 exec /bin/sh: exec format error", "ERROR: failed to solve: exit code: 255");
      await saveDockerfile("FROM --platform=linux/arm64 busybox:1.36\nRUN echo hi\n");
      const action = await run("deploy");
      expect(action.status).toBe("succeeded");
      expect(platforms()).toEqual([undefined, undefined]);
      expect(installs()).toHaveLength(1);
    });

    it("does not build again for a failure an emulator would change nothing about", async () => {
      tools().handler = (request) =>
        isBuild(request) ? { exitCode: 1, tail: ["exec /entry.sh: exec format error"] } : undefined;
      await emulatorsOf(context.deps).prepare("arm64", { log: () => {} });
      await saveDockerfile("FROM busybox:1.36\nRUN /entry.sh\n");
      const action = await run("deploy");
      expect(action.status).toBe("failed");
      expect(action.error).toContain("it is a script whose first line does not say what reads it");
      expect(builds()).toHaveLength(1);
    });

    it("keeps the build's own failure when the server takes no emulator", async () => {
      refuseEmulators();
      failOnce(NO_MATCH);
      await saveDockerfile(`FROM ${ARM_ONLY}\n`);
      const action = await run("deploy");
      expect(action.status).toBe("failed");
      expect(action.error).toContain(
        "An image the build starts from is not made for this server's processor",
      );
      expect(action.log).toContain("cannot register: operation not permitted");
      expect(builds()).toHaveLength(1);
    });

    it("runs through an emulator what was put together from files of another server", async () => {
      context.docker.programs.set("opsifier/shop/web:latest", "arm64");
      await saveDockerfile("FROM scratch\nCOPY . /\n");
      const action = await run("deploy");
      expect(action.status).toBe("succeeded");
      expect(action.log).toContain("One made for x86_64, or built here from its code, runs without one");
      expect((await detail()).emulated).toEqual({ madeFor: "arm64", server: "x86_64" });
    });
  });
});
