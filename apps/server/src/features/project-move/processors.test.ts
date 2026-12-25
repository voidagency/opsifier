import type { ProjectMovePlan, ServiceDetail } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeTools } from "../../core/tools";
import { fakeEngine } from "../backups/testing";
import { EMULATOR_IMAGE, emulatorsOf } from "../processors/emulators";
import { listServiceRecords } from "../services/repo";
import { answerPages, Servers } from "./testing";

/** Published for one processor only, for both, and by a registry that doesn't say. */
const ARM_ONLY = "example/arm-only:1";
const BOTH = "example/both:1";
const PRIVATE = "registry.example.com/shop/private:1";

let servers: Servers;

beforeEach(async () => {
  servers = await Servers.start({ south: "203.0.113.7", north: "203.0.113.8" });
  for (const name of ["main", "south", "north"]) {
    const context = servers.on(name);
    fakeEngine(context, { dump: "CREATE TABLE orders ();\n", sizeBytes: 1000 });
    answerPages(context, {});
    context.docker.publishFor(ARM_ONLY, ["linux/arm64"]);
    context.docker.publishFor(BOTH, ["linux/amd64", "linux/arm64"]);
  }
  // This panel's server and the one in the north have the same processor. The one in the south doesn't.
  const { docker } = servers.on("south");
  docker.engine = { ...docker.engine, architecture: "aarch64" };
  await servers.ask("POST", "/projects", { name: "shop" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await servers.close();
});

async function make(name: string, source: Record<string, unknown>, node = "south"): Promise<void> {
  await servers.ask("POST", "/projects/shop/services", { name, node });
  await servers.ask("PUT", `/projects/shop/services/${name}/source`, source);
  await servers.deploy(name);
}

const plan = (to: string) => servers.ask<ProjectMovePlan>("GET", `/projects/shop/move?to=${to}`);
const about = ({ warnings }: ProjectMovePlan) =>
  warnings
    .filter(({ code }) => /process|emulat|rebuilt/.test(code))
    .map(({ code, service, params }) => ({ code, service, params }));
const detail = (name: string) => servers.ask<ServiceDetail>("GET", `/projects/shop/services/${name}`);
const installsOn = (server: string) =>
  servers.on(server).docker.helpers.filter(({ image }) => image === EMULATOR_IMAGE).length;
const PROCESSORS = { oldProcessor: "arm64", newProcessor: "x86_64" };

describe("a move to a server with another processor", () => {
  it("says what changes for each service, and refuses nothing", async () => {
    await make("one", { image: ARM_ONLY });
    await make("both", { image: BOTH });
    await make("code", { type: "dockerfile", dockerfile: "FROM busybox:1.36\n" });
    await make("hidden", { image: PRIVATE });
    const { docker } = servers.on("south");
    const asked = vi.spyOn(docker, "publishedPlatforms").mockImplementation(async (ref) => {
      if (ref.startsWith("registry.example.com/")) {
        throw new Error("unauthorized");
      }
      return ref.startsWith("example/arm-only") ? ["linux/arm64"] : ["linux/amd64", "linux/arm64"];
    });

    const there = await plan("main");
    expect(there.blockers).toEqual([]);
    expect(about(there)).toEqual([
      { code: "rebuilt", service: "code", params: {} },
      { code: "processor", service: null, params: PROCESSORS },
      { code: "processor_unknown", service: "hidden", params: PROCESSORS },
      { code: "emulated", service: "one", params: PROCESSORS },
    ]);
    // Exactly what runs is asked about, not what its name may mean by now.
    expect(asked.mock.calls.map(([ref]) => ref).sort()).toEqual([
      expect.stringMatching(/^example\/arm-only@sha256:/),
      expect.stringMatching(/^example\/both@sha256:/),
      expect.stringMatching(/^registry\.example\.com\/shop\/private@sha256:/),
    ]);
  });

  it("says nothing of it between two servers that have the same", async () => {
    await make("web", { image: BOTH }, "main");
    const asked = vi.spyOn(servers.context.docker, "publishedPlatforms");
    expect(about(await plan("north"))).toEqual([]);
    expect(asked).not.toHaveBeenCalled();
  });

  it("gets the other server ready while the project still runs, then runs there", async () => {
    await make("one", { image: ARM_ONLY });
    expect((await detail("one")).emulated).toBeNull();
    const main = servers.context;
    const prepared = vi.fn();
    const { install } = emulatorsOf(main.deps);
    emulatorsOf(main.deps).install = async (...given) => {
      const swarm = await servers.on("south").docker.inspectService("shop_one");
      prepared(swarm?.spec.Mode?.Replicated?.Replicas);
      return install(...given);
    };

    const action = await servers.move("main");

    expect(action.error).toBeNull();
    expect(prepared.mock.calls).toEqual([[1]]);
    expect(action.log).toContain("Installing an emulator for arm64 programs on this server");
    expect(await detail("one")).toMatchObject({
      status: "running",
      emulated: { madeFor: "arm64", server: "x86_64" },
    });

    // Back where it was made for: it is itself again there.
    expect((await servers.move("south")).error).toBeNull();
    expect(await detail("one")).toMatchObject({ status: "running", emulated: null });
    expect(installsOn("south")).toBe(0);
  });

  it("builds again there what comes from code, for the processor there", async () => {
    await make("code", { type: "dockerfile", dockerfile: "FROM busybox:1.36\n" });
    const tools = servers.context.deps.tools as FakeTools;
    const action = await servers.move("main");
    expect(action.error).toBeNull();
    const builds = tools.calls.filter(({ args }) => args[0] === "buildx" && args[1] === "build");
    expect(builds.length).toBeGreaterThan(0);
    expect(builds.flatMap(({ args }) => args).some((arg) => arg.startsWith("--platform"))).toBe(false);
    expect(await detail("code")).toMatchObject({ status: "running", emulated: null });
  });

  it("stops nothing when the other server takes no emulator, and says why", async () => {
    await make("one", { image: ARM_ONLY });
    const main = servers.context;
    emulatorsOf(main.deps).runs = async (processor) => processor === "amd64";
    main.docker.helperResult = () => ({
      exitCode: 0,
      stdout: "",
      stderr: "installing: arm64 cannot register: operation not permitted\n",
    });
    const stopped = vi.spyOn(servers.on("south").docker, "updateService");

    const action = await servers.move("main");

    expect(action.status).toBe("failed");
    expect(action.error).toContain(
      "The program in this image is made for arm64 processors, and can't run here.",
    );
    expect(action.error).toContain("operation not permitted");
    expect(stopped).not.toHaveBeenCalled();
    expect(await detail("one")).toMatchObject({ status: "running", node: "south" });
    expect(listServiceRecords(main.deps.db, "shop")).toEqual([]);
  });
});
