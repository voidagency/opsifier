import type { SeriesDetail, SeriesRecipeInput } from "@opsifier/contract";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDriver } from "../../core/docker/fake";
import { until } from "../../testing/nodes";
import { noteCapacityReading } from "../project-expiry/capacity";
import { useShop } from "../project-move/shop-testing";
import { findProject } from "../projects/repo";
import { findService, saveServiceSpec } from "../services/repo";
import { timing as waiting } from "./room";
import { timing as polling } from "./work";

const COPY = "shop-try-1";
const recipe: SeriesRecipeInput = {
  name: "Contact form",
  projects: ["shop"],
  checks: [{ name: "Form", in: "web", script: "echo ok - it sends" }],
};

describe("a series on a project that runs on a node", () => {
  const shop = useShop();
  let ran: string[];

  /** Has the scripts of a server's services run as they do everywhere else: here, a database answers for them all. */
  function runScripts(server: string): void {
    const { docker } = shop.servers.on(server);
    const others = docker.execAttach.bind(docker);
    docker.execAttach = (options) => {
      if (options.marker === undefined) {
        return others(options);
      }
      ran.push(server);
      return FakeDriver.prototype.execAttach.call(docker, options);
    };
  }

  async function run(asked: SeriesRecipeInput): Promise<SeriesDetail> {
    const { status, body } = await shop.servers.send<SeriesDetail>("POST", "/series", asked);
    expect(status, JSON.stringify(body)).toBe(202);
    return until(
      async () => (await shop.servers.send<SeriesDetail>("GET", `/series/${body.id}`)).body,
      ({ state }) => state === "passed" || state === "failed",
    );
  }

  beforeEach(async () => {
    vi.spyOn(polling, "pollMs", "get").mockReturnValue(1);
    vi.spyOn(waiting, "againMs", "get").mockReturnValue(1);
    ran = [];
    for (const server of ["main", "south"]) {
      runScripts(server);
    }
    await shop.makeShop("south");
    return () => vi.restoreAllMocks();
  });

  it("checks a copy made there, and leaves nothing of it on either server", async () => {
    const done = await run(recipe);

    expect(done.rows).toMatchObject([
      { state: "passed", error: null, copy: null, before: [{ points: [{ name: "it sends" }] }] },
    ]);
    expect(ran).toEqual(["south"]);
    const left = (server: string) => findProject(shop.servers.on(server).deps.db, COPY);
    expect(left("main")).toBeUndefined();
    // The name itself goes from there when the panel next speaks to it, as that of any project.
    await until(
      () => left("south"),
      (project) => project === undefined,
    );
  });

  it("looks at the room there, and says which server has none", async () => {
    const { deps } = shop.servers.on("south");
    noteCapacityReading(deps, { at: deps.now(), memoryPercent: 10, cpuPercent: 10, diskPercent: 91 });

    const done = await run(recipe);

    expect(done.rows).toMatchObject([{ state: "undone", error: expect.stringContaining("run on south") }]);
    expect(done.rows[0]?.error).toContain("disk at 91% (limit 80%)");
    expect(findProject(shop.servers.on("main").deps.db, COPY)).toBeUndefined();
  });

  it("makes none of a service that works in a folder of that server, which it alone sees", async () => {
    const { db } = shop.servers.on("south").deps;
    const web = findService(db, "shop", "web");
    if (web === undefined) {
      throw new Error("No web on south");
    }
    const folder = {
      type: "bind",
      hostPath: "/srv/shop",
      mountPath: "/data",
      acknowledgeRisk: false,
    } as const;
    saveServiceSpec(db, "shop", "web", { ...web.spec, mounts: [folder] }, new Date());

    expect((await run(recipe)).rows).toMatchObject([
      {
        state: "undone",
        error: "web can't be tried on a copy: it works in /srv/shop, which its copy would share.",
      },
    ]);
    expect(findProject(shop.servers.on("main").deps.db, COPY)).toBeUndefined();
  });

  it("makes none of services that reach each other from one server to another, as those of a closed copy can't", async () => {
    await shop.makeApp("front", "API_URL=http://web", "main");
    // Nothing joins the two servers: what runs on one never reached the other, in the copy as in the project.
    expect((await run(recipe)).state).toBe("passed");

    await shop.servers.ask("PUT", "/projects/shop/private-network", { enabled: true });
    const [row] = (await run(recipe)).rows;
    expect(row).toMatchObject({ state: "undone", copy: null });
    expect(row?.error).toMatch(/^The services to start are on .+ and .+, which a private network joins/);
    // Those of one server alone are another matter.
    const alone = await run({ ...recipe, prepare: [{ start: ["db", "web"] }] });
    expect(alone.rows).toMatchObject([{ state: "passed", error: null }]);
  });

  it("waits for that server while it is busy, and no longer", async () => {
    const { deps } = shop.servers.on("south");
    const reading = { at: deps.now(), cpuPercent: 10, diskPercent: 10 };
    noteCapacityReading(deps, { ...reading, memoryPercent: 95 });
    const { body } = await shop.servers.send<SeriesDetail>("POST", "/series", recipe);
    const read = async () => (await shop.servers.send<SeriesDetail>("GET", `/series/${body.id}`)).body;
    // Refused once for that reason, it asks again.
    await until(
      async () => (await shop.servers.send<{ log: string }>("GET", `/actions/${body.actionId}`)).body.log,
      (log) => log.includes("Waiting for room.") && log.includes("run on south"),
    );

    noteCapacityReading(deps, { ...reading, memoryPercent: 20 });
    const done = await until(read, ({ state }) => state === "passed" || state === "failed");
    expect(done.state).toBe("passed");
  });
});
