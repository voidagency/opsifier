import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ActionDetail,
  ActionPage,
  CapacityGateState,
  CreatedApiKey,
  ManagedNode,
  ManagedNodeList,
  NodeStatus,
  ProjectList,
  ProjectSummary,
  ServiceDetail,
} from "@opsifier/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  call,
  listenOnLoopback,
  setupAdmin,
  signInMember,
  TEST_PASSWORD,
  type TestContext,
} from "../../../apps/server/src/testing/harness";
import {
  as,
  joinNode,
  type SimulatedSsh,
  startPanel,
  type TestEngine,
  until,
  waitForNode,
} from "../../../apps/server/src/testing/nodes";
import { cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

const ADDRESS = "203.0.113.7";
const FRENCH = { LANG: "fr_FR.UTF-8" };

let context: TestContext;
let ssh: SimulatedSsh;
let edge: TestEngine;
let admin: string;
let server: Awaited<ReturnType<typeof listenOnLoopback>>;
let folder: string;
let cli: TestedCli;
let key: string;

const cliWith = (token: string) => cliFor({ url: server.url, key: token }, folder, async () => undefined);

const keyOf = async (cookie: string): Promise<string> =>
  (
    await call<CreatedApiKey>(context.app, "/api/v1/me/api-keys", {
      ...as(cookie),
      body: { name: "nodes", level: "write" },
    })
  ).body.token;

/** A line of a table, one space between its cells. */
const lines = (text: string) => text.split("\n").map((line) => line.trim().replace(/ {2,}/g, " | "));

beforeAll(async () => {
  ({ context, ssh } = await startPanel());
  admin = await setupAdmin(context.app);
  server = await listenOnLoopback(context.app);
  folder = await mkdtemp(join(tmpdir(), "opsifier-nodes-"));
  key = await keyOf(admin);
  cli = cliWith(key);
  edge = await joinNode({ context, ssh }, admin, "edge", ADDRESS);
  await cli.run(["create", "shop/back", "--image", "nginx:1.27"]);
  await cli.run(["create", "blog/web", "--image", "nginx:1.27"]);
  await cli.run(["create", "empty"]);
});

afterAll(async () => {
  await edge.close();
  await server.close();
  await context.close();
  await rm(folder, { recursive: true, force: true });
});

describe("a service on a node", () => {
  it("is made there, deployed and followed to its end like any other", async () => {
    const created = await cli.run([
      "create",
      "shop/front",
      "--image",
      "nginx:1.27",
      "--node",
      "edge",
      "--deploy",
      "--wait",
    ]);

    expect(created.code, created.stderr).toBe(0);
    expect(jsonOf<ActionDetail>(created)).toMatchObject({
      type: "service.deploy",
      status: "succeeded",
      node: "edge",
    });
    const service = jsonOf<ServiceDetail>(await cli.run(["status", "shop/front"]));
    expect(service).toMatchObject({ node: "edge", status: "running" });
    // On its server, and not on the panel's.
    expect((await edge.context.deps.docker.listServices()).some(({ spec }) => /front/.test(spec.Name))).toBe(
      true,
    );
  });

  it("takes a database and a box as well, the box's own database with it", async () => {
    const database = await cli.run([
      "create",
      "shop/cache",
      "--database",
      "redis",
      "--node",
      "edge",
      "--text",
    ]);
    const box = await cli.run([
      "create",
      "shop/site",
      "--box",
      "php-site",
      "--with-database",
      "mariadb",
      "--node",
      "edge",
      "--text",
    ]);
    const plain = await cli.run(["create", "shop/later", "--node", "edge", "--text"]);

    for (const made of [database, box, plain]) {
      expect(made.code, made.stderr).toBe(0);
      expect(made.stdout).toContain("It is on edge.");
    }
    const { services } = jsonOf<ProjectSummary>(await cli.run(["services", "shop"]));
    expect(Object.fromEntries(services.map(({ name, node }) => [name, node ?? "main"]))).toEqual({
      back: "main",
      cache: "edge",
      front: "edge",
      later: "edge",
      site: "edge",
      "site-db": "edge",
    });
  });

  it("goes on the panel's own server with main, and says nothing of it", async () => {
    const made = await cli.run(["create", "blog/api", "--node", "main", "--text"]);

    expect(made.code, made.stderr).toBe(0);
    expect(made.stdout).toContain("Created blog/api.");
    expect(made.stdout).not.toContain("It is on");
  });

  it("is refused before anything is made when the panel has no such node", async () => {
    const refused = await cli.run(["create", "fresh/web", "--image", "nginx:1.27", "--node", "egde"]);

    expect(refused.code).toBe(5);
    expect(errorOf(refused)).toMatchObject({
      code: "node_not_found",
      message: "There is no node named egde.",
      hint: "opsifier nodes lists them. main is the panel's own server.",
    });
    expect((await cli.run(["services", "fresh"])).code).toBe(5);
  });

  it("is what --node is for: a project can have services on several servers", async () => {
    const refused = await cli.run(["create", "fresh", "--node", "edge"]);

    expect(refused.code).toBe(2);
    expect(errorOf(refused).message).toContain("--node");
  });
});

describe("the lists", () => {
  it("say where each service is, once there is one on a node", async () => {
    const [header, ...rows] = lines((await cli.run(["services", "shop", "--text"])).stdout);
    const [, ...alone] = lines((await cli.run(["services", "blog", "--text"])).stdout);

    expect(header).toBe("PROJECT | SERVICE | NODE | TYPE | STATE | REPLICAS | LAST DEPLOY | IN PROGRESS");
    expect(rows.find((row) => row.startsWith("shop | front"))).toMatch(
      /^shop \| front \| edge \| app \| running/,
    );
    expect(rows.find((row) => row.startsWith("shop | back"))).toMatch(/^shop \| back \| main \| app/);
    // Nothing of this project is on a node: its list is what it always was.
    expect(alone.find((row) => row.startsWith("blog | web"))).toMatch(/^blog \| web \| app/);
  });

  it("are narrowed to one server, in JSON as in text", async () => {
    const names = async (...argv: string[]) =>
      jsonOf<ProjectList>(await cli.run(argv)).projects.map(({ name, services }) => [
        name,
        services.map((service) => service.name).sort(),
      ]);

    expect(await names("projects", "--node", "edge")).toEqual([
      ["shop", ["cache", "front", "later", "site", "site-db"]],
    ]);
    // A project with no service yet is on the panel's own server, as in the interface.
    expect(await names("status", "--node", "main")).toEqual([
      ["blog", ["api", "web"]],
      ["empty", []],
      ["shop", ["back"]],
    ]);
    const one = jsonOf<ProjectSummary>(await cli.run(["services", "shop", "--node", "main"]));
    expect(one.services.map(({ name }) => name)).toEqual(["back"]);
    expect((await cli.run(["services", "blog", "--node", "edge", "--text"])).stdout).toBe(
      "Nothing here is on edge.\n",
    );
  });

  it("are the panel's own answers without --node", async () => {
    const listed = jsonOf<ProjectList>(await cli.run(["projects"]));

    expect(listed.projects.map(({ name }) => name)).toEqual(["blog", "empty", "shop"]);
    expect(listed.projects.flatMap(({ services }) => services)).toHaveLength(8);
  });

  it("refuse a node the panel does not have, rather than show nothing", async () => {
    for (const argv of [["projects"], ["services", "shop"], ["status"], ["actions"]]) {
      const refused = await cli.run([...argv, "--node", "egde"]);

      expect(refused.code, argv.join(" ")).toBe(5);
      expect(errorOf(refused).code).toBe("node_not_found");
    }
  });

  it("have no --node where one service is named", async () => {
    const refused = await cli.run(["status", "shop/front", "--node", "edge"]);

    expect(refused.code).toBe(2);
    expect(errorOf(refused).message).toContain("--node");
  });

  it("tell the activity of each server apart", async () => {
    const there = jsonOf<ActionPage>(await cli.run(["actions", "--node", "edge"]));
    const here = jsonOf<ActionPage>(await cli.run(["actions", "--node", "main"]));
    const all = await cli.run(["actions", "--project", "shop", "--type", "service.deploy", "--text"]);

    expect(there.items.length).toBeGreaterThan(0);
    expect(there.items.every(({ node }) => node === "edge")).toBe(true);
    expect(here.items.length).toBeGreaterThan(0);
    expect(here.items.every(({ node }) => node == null)).toBe(true);
    expect(lines(all.stdout)[0]).toBe("STATUS | ACTION | TARGET | NODE | STARTED | ID");
    expect(lines(all.stdout).find((row) => row.includes("shop/front |"))).toMatch(
      /^succeeded \| service\.deploy \| shop\/front \| edge/,
    );
    const [deploy] = there.items.filter(({ type }) => type === "service.deploy");
    const shown = await cli.run(["action", deploy?.id ?? "", "--text"]);
    expect(lines(shown.stdout)).toContain("Node | edge");
  });
});

describe("a copy of a project spread over several servers", () => {
  const whereIn = async (project: string) => {
    const { services } = jsonOf<ProjectSummary>(await cli.run(["services", project]));
    return services.map(({ name, node }) => `${name} ${node ?? "main"}`);
  };

  it("is spread the same way", async () => {
    const copied = await cli.run(["duplicate", "shop", "shop-try", "--no-deploy", "--wait"]);

    expect(copied.code, copied.stderr).toBe(0);
    expect(copied.stderr).not.toContain("its own server");
    expect(jsonOf<ActionDetail>(copied).status).toBe("succeeded");
    expect(await whereIn("shop-try")).toEqual(await whereIn("shop"));
    expect(await whereIn("shop-try")).toContain("front edge");

    // Nothing of it is left for the tests that follow.
    const { services } = jsonOf<ProjectSummary>(await cli.run(["services", "shop-try"]));
    for (const { name } of services) {
      const removed = await call(context.app, `/api/v1/projects/shop-try/services/${name}`, {
        ...as(admin),
        method: "DELETE",
        body: { confirm: name },
      });
      expect(removed.status, name).toBe(202);
    }
    await until(
      async () => jsonOf<ManagedNodeList>(await cli.run(["nodes"])).nodes[0]?.services,
      (left) => left === 5,
    );
  });

  it("may lack what is on nodes, on a panel older than this command", async () => {
    // Each is refused in the end, for a name that is taken: what is said before is what matters here.
    const older = (project: string) =>
      cli.run(["duplicate", project, "empty"], {
        fetch: async (input, init) =>
          new URL(String(input)).pathname === "/api/v1/system/info"
            ? Response.json({ version: "0.20.0", serverIp: null, simulated: false })
            : fetch(input, init),
      });

    const { code, stderr } = await older("shop");
    expect(code).toBe(6);
    expect(stderr).toContain("This panel runs 0.20.0, and may copy only what is on its own server.");
    expect(stderr).toContain("shop/front (edge)");
    // Nothing to look for in one that has nothing there.
    expect((await older("blog")).stderr).not.toContain("0.20.0");
  });
});

describe("the security watch", () => {
  it("says which servers it leaves alone, until an administrator has it look at them", async () => {
    const warning = /does not look at the services of these servers: edge\./;
    expect((await cli.run(["security"])).stderr).toMatch(warning);

    const watched = await cli.run(["api", "PUT", "/security/nodes/edge", "-d", '{"watched":true}']);
    expect(watched.code, watched.stderr).toBe(0);
    expect((await cli.run(["security"])).stderr).not.toMatch(warning);
  });
});

describe("opsifier nodes", () => {
  it("lists the nodes as the panel does, and says what main is", async () => {
    const listed = jsonOf<ManagedNodeList>(await cli.run(["nodes"]));
    const [header, row, last] = lines((await cli.run(["nodes", "--text"])).stdout);

    expect(listed.nodes).toMatchObject([{ name: "edge", status: "connected", services: 5 }]);
    expect(header).toBe("NODE | STATE | SINCE | SERVICES | VERSION | ADDRESS | NOTE");
    expect(row).toMatch(/^edge \| connected \| [-\d]+ [\d:]+ \| 5 \| \d+\.\d+\.\d+ \| 203\.0\.113\.7$/);
    expect(last).toBe("main is the panel's own server.");
  });

  it("shows a member the nodes their services are on, without what an administrator sees", async () => {
    const seesShop = await signInMember(context.app, admin, "ada@example.com", [
      { project: "shop", role: "viewer" },
    ]);
    const seesBlog = await signInMember(context.app, admin, "bob@example.com", [
      { project: "blog", role: "viewer" },
    ]);

    const theirs = await cliWith(await keyOf(seesShop)).run(["nodes", "--text"]);
    const none = await cliWith(await keyOf(seesBlog)).run(["nodes", "--text"]);

    expect(lines(theirs.stdout)[1]).toMatch(
      /^edge \| connected \| [-\d]+ [\d:]+ \| 5 \| \d+\.\d+\.\d+ \| -$/,
    );
    expect(none.stdout).toContain("No node to show.");
  });

  it.each([
    [{ status: "waiting" }, { problem: { code: "command_expired", detail: null } }, "waiting", "has expired"],
    [
      { status: "blocked" },
      { problem: { code: "identity_changed", detail: null } },
      "needs a check",
      "another SSH identity",
    ],
    [
      { status: "unreachable" },
      { problem: { code: "no_answer", detail: null } },
      "out of reach",
      "nothing answers at 203.0.113.7, port 22",
    ],
    [
      { status: "connected", current: false, version: "0.1.0" },
      { update: { state: "failed", version: "0.2.0", actionId: "a", error: "It did not start." } },
      "connected",
      "did not go to 0.2.0",
    ],
    [{ status: "connected", current: false }, null, "connected", "another version than the panel"],
    [{ status: "connected" }, { visitors: "link" }, "connected", "visitors go through the panel"],
    [{ status: "connected" }, { visitors: "none" }, "connected", "visitors can't reach its sites"],
  ] satisfies Array<
    [{ status: NodeStatus; current?: boolean; version?: string }, object | null, string, string]
  >)("says what to do about a node: %o", async (state, details, word, note) => {
    const [node] = jsonOf<ManagedNodeList>(await cli.run(["nodes"])).nodes as [ManagedNode];
    const answered = { ...node, ...state, details: details && { ...node.details, ...details } };

    const shown = await cli.run(["nodes", "--text"], {
      fetch: async () => Response.json({ nodes: [answered] }),
    });

    const row = lines(shown.stdout)[1] ?? "";
    expect(row).toContain(`edge | ${word} |`);
    expect(row).toContain(note);
  });

  it("says which servers take no new service, and passes on the panel's refusal", async () => {
    const close = (node: string, closed: boolean) =>
      call(context.app, `/api/v1/nodes/${node}`, { ...as(admin), method: "PATCH", body: { closed } });
    await close("edge", true);
    await close("main", true);

    const shown = lines((await cli.run(["nodes", "--text"])).stdout);
    expect(shown[1]).toMatch(/ \| takes no new service for now$/);
    expect(shown[3]).toBe("The panel's own server takes no new service for now.");
    const refused = await cli.run(["create", "shop/more", "--image", "nginx:1.27", "--node", "edge"]);
    expect(errorOf(refused)).toMatchObject({ code: "server_closed" });

    await close("edge", false);
    await close("main", false);
    expect((await cli.run(["nodes", "--text"])).stdout).not.toContain("takes no new service");
  });

  it("speaks French, and takes nothing after it", async () => {
    const env = { OPSIFIER_URL: server.url, OPSIFIER_API_KEY: key, ...FRENCH };
    const shown = await cli.run(["nodes", "--text"], { env });

    expect(lines(shown.stdout)[0]).toBe("NŒUD | ÉTAT | DEPUIS | SERVICES | VERSION | ADRESSE | NOTE");
    expect(lines(shown.stdout)[1]).toContain("edge | connecté |");
    expect((await cli.run(["nodes", "edge"])).code).toBe(2);
  });
});

describe("the load past which a server holds ephemeral projects back", () => {
  it("is each server's own, and off on a node until a person turns it on", async () => {
    const home = await mkdtemp(join(tmpdir(), "opsifier-nodes-person-"));
    const person = cliFor({ url: server.url, key }, home, (code) =>
      call(context.app, `/api/v1/auth/cli/requests/${code}/approve`, {
        ...as(admin),
        body: { currentPassword: TEST_PASSWORD },
      }),
    );
    const gate = async (...argv: string[]) =>
      jsonOf<CapacityGateState>(await person.run(["capacity", ...argv])).settings;
    try {
      expect(errorOf(await person.run(["capacity", "--node", "edge"])).code).toBe("session_required");
      expect((await person.signIn()).code).toBe(0);

      const own = await gate();
      expect(own.enabled).toBe(true);
      expect(await gate("--node", "edge")).toEqual({ ...own, enabled: false });

      const set = { ...own, enabled: false, diskPercent: 95 };
      expect(await gate("set", "--disk", "95", "--node", "edge")).toEqual(set);
      expect(await gate("on", "--node", "edge")).toEqual({ ...set, enabled: true });
      expect(await gate("--node", "edge")).toEqual({ ...set, enabled: true });
      // The panel's own server keeps its limits, and `main` is its name.
      expect(await gate("--node", "main")).toEqual(own);

      expect(errorOf(await person.run(["capacity", "--node", "egde"])).code).toBe("node_not_found");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("the mail of a project on a node", () => {
  it("is held there, and what another server sends is said to leave", async () => {
    const web = await cli.run(["create", "letters/web", "--image", "nginx:1.27", "--node", "edge"]);
    expect(web.code, web.stderr).toBe(0);
    const made = await cli.run(["mail", "hold", "letters"]);
    expect(made.code, made.stderr).toBe(0);
    expect(jsonOf<ServiceDetail>(made)).toMatchObject({ name: "mail", node: "edge" });
    expect(made.stderr).not.toContain("Not held");

    await cli.run(["create", "letters/blog", "--image", "nginx:1.27"]);
    const line =
      "Not held: what blog may send from main, where the project has no mailbox, leaves for real. To hold it too: opsifier mail hold letters/mail-2 --node main";
    for (const words of [
      ["mail", "letters"],
      ["mail", "hold", "letters", "--text"],
    ]) {
      expect((await cli.run(words)).stderr).toContain(line);
    }
    expect((await cli.run(["mail", "wait", "letters", "--timeout", "1"])).stderr).toContain(
      "mail-2 --node main",
    );

    expect((await cli.run(["mail", "hold", "letters/mail-2", "--node", "main"])).stderr).not.toContain(
      "Not held",
    );
  });
});

/** Last, since the node stays away. */
describe("a node out of reach", () => {
  beforeAll(async () => {
    ssh.servers.delete(ADDRESS);
    ssh.cut(ADDRESS);
    await waitForNode(context, admin, "edge", "unreachable");
  });

  it("still has its services in the lists, said to be out of reach", async () => {
    const rows = lines((await cli.run(["services", "shop", "--text"])).stdout);

    expect(rows.find((row) => row.startsWith("shop | front"))).toMatch(
      /^shop \| front \| edge \| app \| out of reach/,
    );
    expect(lines((await cli.run(["nodes", "--text"])).stdout)[1]).toMatch(
      /^edge \| out of reach \| [-\d]+ [\d:]+ \| 7 \| .*nothing answers at 203\.0\.113\.7, port 22$/,
    );
  });

  it("can say or do nothing more about them, and tells when to try again", async () => {
    for (const command of ["status", "restart"]) {
      const refused = await cli.run([command, "shop/front"]);

      expect(refused.code).toBe(1);
      expect(errorOf(refused)).toMatchObject({
        code: "node_unreachable",
        hint: "Try again once opsifier nodes says it is connected.",
      });
    }
    // The panel's own server has nothing to do with it.
    expect((await cli.run(["deploy", "shop/back"])).code).toBe(0);
  });
});
