import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ActionDetail,
  ActionEntry,
  CreatedApiKey,
  PrivateNetworkState,
  ProjectMovePlan,
  ProjectNetworkState,
  ServiceDetail,
} from "@opsifier/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeEngine } from "../../../apps/server/src/features/backups/testing";
import { answerPages, Carrier, Servers } from "../../../apps/server/src/features/project-move/testing";
import { call, listenOnLoopback, TEST_PASSWORD } from "../../../apps/server/src/testing/harness";
import { as } from "../../../apps/server/src/testing/nodes";
import { cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

let servers: Servers;
let server: Awaited<ReturnType<typeof listenOnLoopback>>;
let folder: string;
let cli: TestedCli;
let key: string;

const french = () => ({ LANG: "fr_FR.UTF-8", OPSIFIER_URL: server.url, OPSIFIER_API_KEY: key });
/** A line of a table, one bar between its cells. */
const lines = (text: string) => text.split("\n").map((line) => line.trim().replace(/ {2,}/g, " | "));

beforeAll(async () => {
  servers = await Servers.start(
    { edge: "203.0.113.7" },
    { env: { OPSIFIER_HELPER_IMAGE: "opsifier/helper:test" } },
  );
  for (const name of ["main", "edge"]) {
    fakeEngine(servers.on(name), { dump: "CREATE TABLE orders ();\n", sizeBytes: 5_000_000 });
    answerPages(servers.on(name), {});
  }
  new Carrier(servers, ["main", "edge"]);
  server = await listenOnLoopback(servers.context.app);
  folder = await mkdtemp(join(tmpdir(), "opsifier-servers-"));
  key = (
    await call<CreatedApiKey>(servers.context.app, "/api/v1/me/api-keys", {
      ...as(servers.admin),
      body: { name: "servers", level: "write" },
    })
  ).body.token;
  cli = cliFor({ url: server.url, key }, folder, (code) =>
    servers.ask("POST", `/auth/cli/requests/${code}/approve`, { currentPassword: TEST_PASSWORD }),
  );

  await servers.ask("POST", "/projects", { name: "shop" });
  const { activeAction } = await servers.ask<{ activeAction: ActionEntry }>(
    "POST",
    "/projects/shop/databases",
    { name: "db", engine: "postgres", databaseName: "app" },
  );
  expect((await servers.finished(activeAction.id)).status).toBe("succeeded");
  await servers.context.docker.createVolume({ name: "shop_db_data", labels: {} });
  await cli.run(["create", "shop/web", "--image", "nginx:1.27"]);
  await cli.run(["config", "set", "shop/web", "DATABASE_URL=postgres://app:x@shop_db:5432/app"]);
  const deployed = await cli.run(["deploy", "shop/web", "--wait"]);
  expect(deployed.code, deployed.stderr).toBe(0);
});

afterAll(async () => {
  await server.close();
  await servers.close();
  await rm(folder, { recursive: true, force: true });
});

describe("moving a service to another server", () => {
  it("says what it would do, and moves nothing until it is told to", async () => {
    const checked = await cli.run(["move", "shop/db", "--to", "edge", "--check"]);
    expect(checked.code, checked.stderr).toBe(0);
    expect(jsonOf<ProjectMovePlan>(checked)).toMatchObject({
      from: "main",
      to: "edge",
      service: "db",
      restarts: [{ service: "web", server: "main" }],
      privateNetwork: { turnsOn: true },
    });

    const asked = await cli.run(["move", "shop/db", "--to", "edge"]);
    expect(asked.code).toBe(2);
    expect(errorOf(asked).code).toBe("confirmation_required");
    const said = errorOf(asked).message;
    expect(said).toContain("shop/db goes from main to edge.");
    expect(said).toContain("Data to copy: 4.8 MB.");
    expect(said).toContain("web on main calls it: it stops meanwhile, and starts again at the end.");
    expect(said).toContain("UDP port 51820 of edge, or 51820 of main, has to be open to the other server.");
    expect(said).toContain("Run it again with --yes to move it.");
    expect(jsonOf<ServiceDetail>(await cli.run(["status", "shop/db"])).node ?? "main").toBe("main");
  });

  it("refuses to part what works together without the network, and says so", async () => {
    const refused = await cli.run(["move", "shop/db", "--to", "edge", "--no-private-network", "--yes"]);
    expect(refused.code).toBe(6);
    expect(errorOf(refused).message).toMatch(
      /To put right first:\n {2}- What moves and what stays call each/,
    );

    const whole = await cli.run(["move", "shop", "--to", "edge", "--no-private-network", "--yes"]);
    expect(whole.code).toBe(2);
    const nowhere = await cli.run(["move", "shop/db"], { env: french() });
    expect(nowhere.code).toBe(2);
    expect(errorOf(nowhere).message).toContain("--to <nœud>");
  });

  it("moves it with its data, then shows where it is reached from", async () => {
    const moved = await cli.run(["move", "shop/db", "--to", "edge", "--yes", "--wait"]);
    expect(moved.code, moved.stderr).toBe(0);
    expect(jsonOf<ActionDetail>(moved)).toMatchObject({ type: "project.move", status: "succeeded" });
    expect(jsonOf<ServiceDetail>(await cli.run(["status", "shop/db"])).node).toBe("edge");

    const network = await cli.run(["network", "shop"]);
    expect(network.code, network.stderr).toBe(0);
    expect(jsonOf<ProjectNetworkState>(network)).toMatchObject({
      enabled: true,
      endpoints: [
        { service: "db", server: "edge", host: "shop_db", port: 5432, reachableFrom: ["main", "edge"] },
        { service: "web", server: "main", host: "shop_web", reachableFrom: ["main", "edge"] },
      ],
    });
    const text = lines((await cli.run(["network", "shop", "--text"])).stdout);
    expect(text).toContain("The services of shop are connected from one server to another.");
    expect(text[1]).toMatch(/^main and edge are connected\. Last contact: \d{4}-\d{2}-\d{2} \d{2}:\d{2}\.$/);
    expect(text).toContain("SERVICE | PRIVATE ADDRESS | NODE | REACHED FROM");
    expect(text).toContain("db | shop_db:5432 | edge | main, edge");
  });
});

describe("the private network", () => {
  it("shows each server and changes the port it is met on", async () => {
    const text = lines((await cli.run(["network", "--text"])).stdout);
    expect(text[0]).toBe("NODE | STATE | ADDRESS | UDP PORT");
    expect(text).toContain("edge | on | 203.0.113.7 | 51820");

    const asKey = await cli.run(["network", "port", "edge", "51999"]);
    expect(errorOf(asKey).code).toBe("session_required");
    expect((await cli.signIn()).code).toBe(0);
    const changed = await cli.run(["network", "port", "edge", "51999"]);
    expect(changed.code, changed.stderr).toBe(0);
    expect(jsonOf<PrivateNetworkState>(changed).servers.map(({ server, port }) => [server, port])).toEqual([
      ["main", 51820],
      ["edge", 51999],
    ]);
    expect((await cli.run(["network", "port", "edge", "0"])).code).toBe(2);
    expect((await cli.run(["network", "port", "nowhere", "51820"])).code).toBe(5);
  });

  it("is turned off once that is confirmed, and on again", async () => {
    const asked = await cli.run(["network", "off", "shop"], { env: french() });
    expect(asked.code).toBe(2);
    expect(errorOf(asked).message).toContain("ne se joindront plus d'un serveur à l'autre");

    const off = await cli.run(["network", "off", "shop", "--yes", "--text"]);
    expect(off.stdout).toContain("The private network of shop is off");
    expect(lines(off.stdout)).toContain("db | shop_db:5432 | edge | edge");
    expect(jsonOf<ProjectNetworkState>(await cli.run(["network", "on", "shop"])).enabled).toBe(true);
  });
});
