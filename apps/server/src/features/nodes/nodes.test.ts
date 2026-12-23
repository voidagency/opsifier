import { readdirSync, readFileSync } from "node:fs";
import type { ActionPage, JoinStatus, ManagedNodeList, NodeCommand, RemovedNode } from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodes } from "../../core/db/schema";
import { keysFile } from "../../core/link";
import { apiErrorOf, call, setupAdmin, signInMember, type TestContext } from "../../testing/harness";
import {
  as,
  Joining,
  joinNode,
  newHostKey,
  nodeOf,
  type SimulatedSsh,
  startEngine,
  startPanel,
  type TestEngine,
  until,
  waitForNode,
} from "../../testing/nodes";
import { signJoin } from "./signing";

let context: TestContext;
let ssh: SimulatedSsh;
let admin: string;
const engines: TestEngine[] = [];

beforeEach(async () => {
  ({ context, ssh } = await startPanel());
  admin = await setupAdmin(context.app);
});

afterEach(async () => {
  await context.close();
  await Promise.all(engines.splice(0).map((engine) => engine.close()));
});

const add = (body: unknown, cookie = admin) =>
  call<NodeCommand>(context.app, "/api/v1/nodes", { ...as(cookie), body });
const join = async (name: string, address?: string) => {
  const engine = await joinNode({ context, ssh }, admin, name, address);
  engines.push(engine);
  return engine;
};
const node = (name: string) => nodeOf(context, admin, name);

describe("adding a node", () => {
  it("gives a command that is shown once, and waits", async () => {
    const { status, body } = await add({ name: "front" });
    expect(status).toBe(201);
    expect(body.command).toMatch(
      /^curl -fsSL https:\/\/raw\.githubusercontent\.com\/voidagency\/opsifier\/main\/scripts\/install\.sh \| sudo bash -s -- --join 'https:\/\/panel\.203\.0\.113\.10\.sslip\.io\/join\/[\w-]{21}#[\w-]{43}' --version \S+$/,
    );
    expect(body.node).toMatchObject({ name: "front", status: "waiting", services: 0, version: null });
    expect(body.node.details?.commandExpiresAt).toBe(body.expiresAt);
    expect(JSON.stringify((await call(context.app, "/api/v1/nodes", as(admin))).body)).not.toContain("#");
  });

  it("keeps the code out of the activity and seals it at rest", async () => {
    const { body } = await add({ name: "front" });
    const secret = /#([\w-]{43})'/.exec(body.command)?.[1] ?? "";
    expect(secret).not.toBe("");
    const { body: activity } = await call(context.app, "/api/v1/actions", as(admin));
    expect(JSON.stringify(activity)).toContain("Add the node front");
    expect(JSON.stringify(activity)).not.toContain(secret);
    expect(JSON.stringify(context.deps.db.select().from(nodes).all())).not.toContain(secret);
  });

  it("refuses a name that is taken, reserved or not one", async () => {
    await add({ name: "front" });
    expect(apiErrorOf(await add({ name: "front" })).code).toBe("node_exists");
    for (const name of ["main", "all", "Front", "-a", ""]) {
      expect((await add({ name })).status).toBe(400);
    }
  });

  it("is for administrators signed in, and says nothing to anyone else", async () => {
    const member = await signInMember(context.app, admin, "member@example.com", []);
    await add({ name: "front" });
    expect((await add({ name: "other" }, member)).status).toBe(403);
    expect((await call<ManagedNodeList>(context.app, "/api/v1/nodes", as(member))).body.nodes).toEqual([]);
    expect((await call(context.app, "/api/v1/nodes/front", as(member))).status).toBe(404);
    const key = await call<{ token: string }>(context.app, "/api/v1/me/api-keys", {
      ...as(admin),
      body: { name: "ci", level: "write" },
    });
    const withKey = { headers: { authorization: `Bearer ${key.body.token}` } };
    expect((await call(context.app, "/api/v1/nodes", { ...withKey, body: { name: "x" } })).status).toBe(403);
    expect((await call(context.app, "/api/v1/nodes", withKey)).status).toBe(200);
  });
});

describe("the exchange", () => {
  it("connects a server that has the code, and tells it so", async () => {
    const { body } = await add({ name: "front" });
    const joining = new Joining(context, body.command, "203.0.113.7");
    expect((await call(context.app, `/api/v1/node-join/${joining.id}`)).body).toEqual({ node: "front" });

    const hello = await joining.hello();
    expect(hello).toMatchObject({ node: { name: "front" }, version: context.deps.config.version });
    expect(hello.publicKey).toMatch(/^ssh-ed25519 \S+ opsifier-panel$/);

    const engine = await startEngine(hello.node.id, { hostKey: joining.hostKey });
    engines.push(engine);
    ssh.servers.set("203.0.113.7", engine.server);
    expect(await joining.step<JoinStatus>("status", {})).toEqual({ state: "pending", problem: null });
    await joining.ready(["10.0.0.4"]);
    await until(
      () => joining.step<JoinStatus>("status", {}),
      ({ state }) => state === "connected",
    );
    expect(await node("front")).toMatchObject({
      status: "connected",
      version: context.deps.config.version,
      current: true,
      details: { address: "203.0.113.7", port: 22, commandExpiresAt: null, problem: null },
    });
    // Its work done, the command opens nothing any more.
    expect((await call(context.app, `/api/v1/node-join/${joining.id}`)).status).toBe(409);
    await expect(joining.hello()).rejects.toThrow("join_used");
  });

  it("is for the first server that uses the command, and for no other", async () => {
    const { body } = await add({ name: "front" });
    const first = new Joining(context, body.command, "203.0.113.7");
    const second = new Joining(context, body.command, "198.51.100.9");
    const { node: self } = await first.hello();

    // Run on a second server while the first is still installing.
    await expect(second.hello()).rejects.toThrow("join_taken");
    await expect(second.ready(["198.51.100.9"])).rejects.toThrow("join_taken");
    expect((await node("front")).details?.hostKeys).toEqual([]);

    // The first one can start over, after a download that failed for instance.
    await first.hello();
    const engine = await startEngine(self.id, { hostKey: first.hostKey });
    engines.push(engine);
    ssh.servers.set("203.0.113.7", engine.server);
    await first.ready([]);
    expect((await waitForNode(context, admin, "front", "connected")).details?.address).toBe("203.0.113.7");
  });

  it("goes to another server once an administrator makes a new command", async () => {
    await new Joining(context, (await add({ name: "front" })).body.command).hello();
    const { body } = await call<NodeCommand>(context.app, "/api/v1/nodes/front/join", {
      ...as(admin),
      method: "POST",
    });
    expect((await new Joining(context, body.command).hello()).node.name).toBe("front");
  });

  it("asks a server who it is before anything else", async () => {
    const { body } = await add({ name: "front" });
    const joining = new Joining(context, body.command);
    await expect(joining.step("hello", {})).rejects.toThrow("validation_failed");
    await expect(joining.step("hello", { hostKeys: ["not a key"] })).rejects.toThrow("validation_failed");
    await expect(joining.step("ready", { hostKeys: [joining.hostKey] })).rejects.toThrow("validation_failed");
  });

  it("lets nobody take the place of a server it has connected, even while that one is away", async () => {
    const { body } = await add({ name: "front" });
    const joining = new Joining(context, body.command, "203.0.113.7");
    const hello = await joining.hello();
    const engine = await startEngine(hello.node.id, { hostKey: joining.hostKey });
    engines.push(engine);
    ssh.servers.set("203.0.113.7", engine.server);
    await joining.ready([]);
    const joined = await waitForNode(context, admin, "front", "connected");
    ssh.servers.delete("203.0.113.7");
    ssh.cut("203.0.113.7");
    const away = await waitForNode(context, admin, "front", "unreachable");
    expect(away.details?.commandExpiresAt).toBeNull();

    // Well within the hour, somebody who read the command in a chat.
    const other = new Joining(context, body.command, "198.51.100.9");
    await expect(other.hello()).rejects.toThrow("join_taken");
    await expect(other.ready(["198.51.100.9"])).rejects.toThrow("join_taken");
    expect((await call(context.app, `/api/v1/node-join/${joining.id}`)).status).toBe(409);
    expect((await node("front")).details?.hostKeys).toEqual(joined.details?.hostKeys);

    // It takes a new command, which only an administrator can ask for.
    const renewed = await call<NodeCommand>(context.app, "/api/v1/nodes/front/join", {
      ...as(admin),
      method: "POST",
    });
    await new Joining(context, renewed.body.command, "203.0.113.7").hello();
  });

  it("refuses what is not signed with the code, or was signed for another step", async () => {
    const joining = new Joining(context, (await add({ name: "front" })).body.command);
    const other = new Joining(context, (await add({ name: "back" })).body.command);
    const code = (from: Joining) => (from as unknown as { code: Parameters<typeof signJoin>[0] }).code;
    const forged = signJoin(code(other), "hello", "request", {});
    expect(apiErrorOf(await joining.post("hello", forged)).code).toBe("join_signature");
    const hello = signJoin(code(joining), "hello", "request", { hostKeys: [joining.hostKey] });
    expect((await joining.post("ready", hello)).status).toBe(401);
    const changed = { ...hello, body: '{"port":1}' };
    expect((await joining.post("hello", changed)).status).toBe(401);
    const answer = signJoin(code(joining), "hello", "answer", {});
    expect((await joining.post("hello", answer)).status).toBe(401);
    expect((await joining.post("hello", hello)).status).toBe(200);
  });

  it("ends an hour later, or as soon as there is a newer command", async () => {
    const first = new Joining(context, (await add({ name: "front" })).body.command);
    const { body } = await call<NodeCommand>(context.app, "/api/v1/nodes/front/join", {
      ...as(admin),
      method: "POST",
    });
    await expect(first.hello()).rejects.toThrow("join_unknown");
    const second = new Joining(context, body.command);
    await second.hello();
    context.advance(61 * 60_000);
    await expect(second.hello()).rejects.toThrow("join_expired");
    expect(await node("front")).toMatchObject({
      status: "waiting",
      details: { problem: { code: "command_expired" }, commandExpiresAt: null },
    });
  });

  it("looks for the server where its request came from, then where it says it is", async () => {
    const { body } = await add({ name: "front", address: "front.example.com", port: 2222 });
    const joining = new Joining(context, body.command, "198.51.100.9");
    const { node: self } = await joining.hello();
    const engine = await startEngine(self.id, { hostKey: joining.hostKey });
    engines.push(engine);
    ssh.servers.set("10.0.0.4", engine.server);
    // Another machine answers at the address the request came from: it is not the server, and no alarm.
    ssh.servers.set("198.51.100.9", { ...engine.server, hostKey: newHostKey() });
    await joining.ready(["127.0.0.1", "169.254.1.2", "10.0.0.4", "not an address"]);
    const found = await waitForNode(context, admin, "front", "connected");
    expect(found.details).toMatchObject({ address: "10.0.0.4", port: 22 });
    expect(ssh.attempts.slice(0, 4)).toEqual([
      "front.example.com:2222",
      "front.example.com:22",
      "198.51.100.9:22",
      "10.0.0.4:22",
    ]);
  });
});

describe("the link", () => {
  it("comes back by itself after the network was cut", async () => {
    const engine = await join("front");
    ssh.servers.delete("203.0.113.7");
    ssh.cut("203.0.113.7");
    const down = await waitForNode(context, admin, "front", "unreachable");
    expect(down.details?.problem?.code).toBe("no_answer");
    ssh.servers.set("203.0.113.7", engine.server);
    await waitForNode(context, admin, "front", "connected");
  });

  it("waits for an engine that restarts, without starting over", async () => {
    const engine = await join("front");
    const attempts = ssh.attempts.length;
    await engine.restart();
    await waitForNode(context, admin, "front", "connected");
    expect(ssh.attempts).toHaveLength(attempts);
  });

  it("says so when the server answers and its engine does not", async () => {
    const engine = await join("front");
    await engine.stop();
    const silent = await waitForNode(context, admin, "front", "unreachable");
    expect(silent.details?.problem?.code).toBe("engine_silent");
  });

  it("stops at another identity until somebody has looked", async () => {
    const engine = await join("front");
    ssh.servers.set("203.0.113.7", { ...engine.server, hostKey: newHostKey() });
    ssh.cut("203.0.113.7");
    const blocked = await waitForNode(context, admin, "front", "blocked");
    expect(blocked.details?.problem).toEqual({
      code: "identity_changed",
      detail: "Host key verification failed.",
    });
    const attempts = ssh.attempts.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(ssh.attempts).toHaveLength(attempts);

    ssh.servers.set("203.0.113.7", engine.server);
    const retried = await call(context.app, "/api/v1/nodes/front/reconnect", {
      ...as(admin),
      method: "POST",
    });
    expect(retried.status).toBe(200);
    await waitForNode(context, admin, "front", "connected");
  });

  it("stops at a server that no longer takes the key, across a restart of the panel", async () => {
    const engine = await join("front");
    ssh.servers.set("203.0.113.7", { ...engine.server, refusesKey: true });
    ssh.cut("203.0.113.7");
    await waitForNode(context, admin, "front", "blocked");
    const [row] = context.deps.db.select().from(nodes).all();
    expect(row?.blocked?.code).toBe("key_refused");
  });

  it("does not take one engine for another", async () => {
    await join("front");
    const other = await join("back", "203.0.113.8");
    ssh.servers.set("203.0.113.7", {
      ...other.server,
      hostKey: context.deps.db.select().from(nodes).where(eq(nodes.name, "front")).get()?.hostKeys[0] ?? "",
    });
    ssh.cut("203.0.113.7");
    const blocked = await waitForNode(context, admin, "front", "blocked");
    expect(blocked.details?.problem?.code).toBe("wrong_engine");
  });

  it("leaves no private key on the disk once it is open", async () => {
    await join("front");
    expect(readdirSync(`${context.dataDir}/tmp`).filter((name) => name.startsWith("link-"))).toEqual([]);
  });
});

describe("the activity of a node", () => {
  const list = async () =>
    (await call<ActionPage>(context.app, "/api/v1/actions", as(admin))).body.items.map(
      ({ type, title, node: where }) => ({ type, title, node: where ?? null }),
    );

  it("is copied from the day it joined, not from before", async () => {
    const { body } = await add({ name: "front" });
    const joining = new Joining(context, body.command, "203.0.113.7");
    const { node: self } = await joining.hello();
    const engine = await startEngine(self.id, { hostKey: joining.hostKey });
    engines.push(engine);
    engine.context.deps.actions.record({ type: "docker.cleanup", title: "Clean up, long ago" });
    ssh.servers.set("203.0.113.7", engine.server);
    await joining.ready([]);
    await waitForNode(context, admin, "front", "connected");
    await until(
      () => context.deps.db.select().from(nodes).get()?.actionsSeq ?? 0,
      (seq) => seq > 0,
    );
    engine.context.deps.actions.record({ type: "docker.cleanup", title: "Clean up, today" });
    const items = await until(list, (found) => found.some(({ title }) => title === "Clean up, today"));
    expect(items[0]).toEqual({ type: "docker.cleanup", title: "Clean up, today", node: "front" });
    expect(items).toContainEqual({
      type: "node.connect",
      title: "The server 203.0.113.7 joined as front",
      node: null,
    });
    expect(items.map(({ title }) => title)).not.toContain("Clean up, long ago");
  });

  it("catches up with what was done while the link was down", async () => {
    const engine = await join("front");
    ssh.servers.delete("203.0.113.7");
    ssh.cut("203.0.113.7");
    await waitForNode(context, admin, "front", "unreachable");
    engine.context.deps.actions.record({ type: "docker.cleanup", title: "Clean up, alone" });
    ssh.servers.set("203.0.113.7", engine.server);
    await until(list, (found) => found.some(({ title }) => title === "Clean up, alone"));
  });
});

describe("the engine of a node", () => {
  it("has no name for people to open, and never looks for a release", async () => {
    const engine = await join("front");
    const { config, proxy } = engine.context.deps;
    expect(config.releasesUrl).toBeNull();
    const routes = JSON.stringify(await proxy.readAll());
    expect(routes).not.toContain("opsifier-panel-http");
    expect(JSON.stringify(await context.deps.proxy.readAll())).toContain("opsifier-panel-http");
  });
});

describe("changing and removing a node", () => {
  it("follows a server to another address", async () => {
    const engine = await join("front");
    ssh.servers.delete("203.0.113.7");
    ssh.servers.set("203.0.113.20", engine.server);
    const changed = await call(context.app, "/api/v1/nodes/front", {
      ...as(admin),
      method: "PATCH",
      body: { name: "web", address: "203.0.113.20" },
    });
    expect(changed.status).toBe(200);
    const found = await waitForNode(context, admin, "web", "connected");
    expect(found.details?.address).toBe("203.0.113.20");
  });

  it("takes the key out of the server and forgets it, asked by its name", async () => {
    const engine = await join("front");
    const remove = (confirm: string) =>
      call<RemovedNode>(context.app, "/api/v1/nodes/front", {
        ...as(admin),
        method: "DELETE",
        body: { confirm },
      });
    expect(apiErrorOf(await remove("back")).code).toBe("confirmation_mismatch");
    const { status, body } = await remove("front");
    expect(status).toBe(200);
    expect(body.keyRemoved).toBe(true);
    expect(body.leaveCommand).toContain("--leave");
    expect(readFileSync(keysFile(engine.server.socket), "utf8")).toBe("");
    expect((await call<ManagedNodeList>(context.app, "/api/v1/nodes", as(admin))).body.nodes).toEqual([]);
  });

  it("says what is left to do on a server that can't be told", async () => {
    await join("front");
    ssh.servers.clear();
    ssh.cut("203.0.113.7");
    await waitForNode(context, admin, "front", "unreachable");
    const { body } = await call<RemovedNode>(context.app, "/api/v1/nodes/front", {
      ...as(admin),
      method: "DELETE",
      body: { confirm: "front" },
    });
    expect(body.keyRemoved).toBe(false);
  });

  it("lets go of a server that starts an answer and never ends it", async () => {
    const engine = await join("front");
    const real = engine.context.app.fetch.bind(engine.context.app);
    vi.spyOn(engine.context.app, "fetch").mockImplementation((request, ...rest) =>
      new URL(request.url).pathname.endsWith("/link/leave")
        ? new Response(
            new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode("{")) }),
          )
        : real(request, ...rest),
    );
    const { status, body } = await call<RemovedNode>(context.app, "/api/v1/nodes/front", {
      ...as(admin),
      method: "DELETE",
      body: { confirm: "front" },
    });
    expect([status, body.keyRemoved]).toEqual([200, false]);
    expect((await call<ManagedNodeList>(context.app, "/api/v1/nodes", as(admin))).body.nodes).toEqual([]);
  });
});
