import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ActionEntry, ConsoleInfo, IssuedBoxIdeToken, UserList } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { PANEL_PROTOCOL, SESSION_PROTOCOL_PREFIX } from "../../core/realtime";
import {
  apiErrorOf,
  call,
  createTestContext,
  listenOnLoopback,
  setupAdmin,
  type TestContext,
} from "../../testing/harness";
import { boxWorkspaceDir } from "../box/service";
import { Callers, refusalOf, type Send } from "./testing";

const WEB = "/projects/shop/services/web";
const HELD = [403, "browser_required"];

let context: TestContext;
let panel: Callers;

beforeEach(async () => {
  context = await createTestContext({ env: { OPSIFIER_HELPER_IMAGE: "busybox:1.37" } });
  panel = new Callers(context.app, await setupAdmin(context.app));
  await panel.serverStages();
  await panel.must("POST", "/projects", { name: "shop" });
  await panel.deployed("web", "nginx:1.26");
});

afterEach(() => context.close());

describe("a session that the command line keeps", () => {
  /** What would let whoever holds it undo what holds programs back, or come back as somebody at the panel. */
  const ways = async () => {
    const { users } = await panel.must<UserList>("GET", "/users");
    const admin = users.find(({ email }) => email === "admin@example.com")?.id;
    return [
      ["POST", "/users", { email: "mia@example.com", password: "a-Long-passw0rd-of-its-own", role: "admin" }],
      ["PUT", `/users/${admin}`, { password: "a-Long-passw0rd-of-its-own" }],
      ["POST", `/users/${admin}/active`, { active: true }],
      ["POST", "/users/invitations", { emails: ["mia@example.com"], role: "admin", channel: null }],
      ["POST", "/users/invitations/any/resend", {}],
      ["PUT", `/projects/shop/members/${admin}`, { role: "maintainer" }],
      ["PUT", "/projects/shop/profile", {}],
      ["PUT", "/server-purpose", { purpose: "staging" }],
      ["PUT", "/server/proxy/custom-config", { config: "" }],
      ["PUT", "/server/proxy/environment", { env: "" }],
      ["POST", "/system/update/rollback", {}],
    ] as const;
  };

  it("goes round nothing once something is in production, in whichever project", async () => {
    const terminal = await panel.commandLine();
    await panel.declare("web", "production");
    const said = await Promise.all(
      (await ways()).map(async ([method, path, body]) => [
        `${method} ${path.replace(/\/users\/[^/]{12,}/, "/users/x").replace(/\/members\/.*/, "/members/x")}`,
        ...(await refusalOf(terminal(method, path, body))),
      ]),
    );
    expect(said.filter(([, , code]) => code !== "browser_required")).toEqual([]);
    expect((await panel.must<UserList>("GET", "/users")).users).toHaveLength(1);
    // What a person does at the panel is as it was.
    expect((await panel.person("PUT", "/server-purpose", { purpose: "staging" })).status).toBe(200);
    // And what only takes away can be done from anywhere.
    expect((await refusalOf(terminal("DELETE", "/users/nobody")))[1]).not.toBe("browser_required");
  });

  /** What would lead elsewhere, or stop, all that a server runs: what is in production is part of it. */
  const forAll = [
    ["POST", "/domains/custom", { domain: "example.org" }],
    ["DELETE", "/domains/custom/any"],
    ["POST", "/certificates", {}],
    ["DELETE", "/certificates/any"],
    ["PUT", "/attack-watch", {}],
    ["PUT", "/server/service-domain", { domain: null }],
    // The load past which no project with a date is deployed, and the watch for vulnerabilities waits.
    ["PUT", "/server/capacity-gate", { enabled: true, memoryPercent: 10, cpuPercent: 10, diskPercent: 10 }],
    ["PUT", "/nodes/far/server/capacity-gate", { enabled: true }],
    ["PUT", "/server/panel-domain", { customDomain: "panel.example.com", serveOnIp: true }],
    ["PUT", "/server/proxy/trusted-proxies", { ranges: [] }],
    ["POST", "/server/proxy/restart", { confirm: "restart" }],
    ["POST", "/server/reboot", { confirm: "reboot" }],
    ["PUT", "/direct-visitors/far", { on: true }],
    ["PUT", "/direct-visitors/far/names/www.example.com", { on: true }],
    ["PUT", "/private-network/servers/far", {}],
    ["DELETE", "/nodes/far", { confirm: "far" }],
    ["POST", "/nodes/far/server/reboot", { confirm: "reboot" }],
    ["PUT", "/nodes/far/server/service-domain", { domain: null }],
    // The password that visitors are asked for, whatever they come to see.
    ["POST", "/server-purpose/users", { username: "robot" }],
    ["PUT", "/server-purpose/users/any", {}],
    ["DELETE", "/server-purpose/users/any"],
    ["DELETE", "/nodes/far/server-purpose/users/any"],
    // The names the panel gives are made from the first, and the panel gets to a server by the others.
    ["PUT", "/server/panel/ip", { ip: "192.0.2.99" }],
    ["POST", "/server/panel/refresh-ip"],
    ["PATCH", "/nodes/far", { address: "192.0.2.99" }],
    ["POST", "/nodes/far/join"],
  ] as const;

  it("neither stops nor leads elsewhere what a whole server runs, and says what a person can be asked for", async () => {
    const terminal = await panel.commandLine();
    const code = async (send: Send, [method, path, body]: (typeof forAll)[number]) =>
      (await refusalOf(send(method, path, body)))[1];
    // Nothing is in production yet: whatever these are answered, it is not that.
    for (const one of forAll.filter(([, path]) => /any|far/.test(path) && !path.includes("server/"))) {
      expect(await code(terminal, one), one[1]).not.toBe("browser_required");
    }
    await panel.declare("web", "production");
    for (const one of forAll) {
      expect(await code(terminal, one), one[1]).toBe("browser_required");
    }
    const asked = await Promise.all(
      forAll.map(async ([method, path, body]) => [
        path,
        apiErrorOf(await terminal(method, path, body)).params?.askable === "yes",
      ]),
    );
    expect(asked.filter(([, can]) => can).map(([path]) => path)).toEqual([
      "/server/proxy/restart",
      "/direct-visitors/far",
      "/direct-visitors/far/names/www.example.com",
    ]);
    const told = (await panel.activity("pipeline.refused")).map(({ title }) => title);
    expect(told).toContain("Refuse to call PATCH nodes/far");
    expect(told).toHaveLength(forAll.length);
    // A person at the panel is answered about what they ask.
    expect(await code(panel.person, ["DELETE", "/nodes/far", { confirm: "far" }])).not.toBe(
      "browser_required",
    );
  });

  it("goes round nothing either as soon as pipelines may act", async () => {
    const terminal = await panel.commandLine();
    await panel.turn(true);
    for (const [method, path, body] of await ways()) {
      expect(await refusalOf(terminal(method, path, body)), path).toEqual(HELD);
    }
  });

  it("gets back what it could do once what was in production is gone", async () => {
    const terminal = await panel.commandLine();
    const sheet = () => refusalOf(terminal("PUT", "/projects/shop/profile", {}));
    await panel.declare("web", "production");
    expect(await sheet()).toEqual(HELD);
    const gone = await panel.person<ActionEntry>("DELETE", WEB, { confirm: "web" });
    expect((await panel.ended(gone.body.id)).status).toBe("succeeded");
    expect((await sheet())[1]).not.toBe("browser_required");
  });

  it("does all of it as before where nobody uses any of this", async () => {
    const terminal = await panel.commandLine();
    await panel.declare("web", "staging");
    for (const [method, path, body] of await ways()) {
      expect((await refusalOf(terminal(method, path, body)))[1], path).not.toBe("browser_required");
    }
    expect((await panel.must<UserList>("GET", "/users")).users).toHaveLength(2);
  });
});

describe("a console", () => {
  let close: () => Promise<void>;
  let url: string;
  const sockets: WebSocket[] = [];

  beforeEach(async () => {
    ({ url, close } = await listenOnLoopback(context.app, (server) => context.deps.realtime.attach(server)));
  });

  afterEach(async () => {
    for (const socket of sockets.splice(0)) {
      socket.terminate();
    }
    context.deps.realtime.close();
    await close();
  });

  /** What opening one with that session is answered: 101 when it opens. */
  const opened = (token: string, path: string) =>
    new Promise<number>((resolve) => {
      const socket = new WebSocket(`${url.replace("http", "ws")}/api/v1/terminal/${path}`, [
        PANEL_PROTOCOL,
        `${SESSION_PROTOCOL_PREFIX}${token}`,
      ]);
      sockets.push(socket);
      socket.once("open", () => resolve(101));
      socket.once("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0));
      socket.on("error", () => resolve(0));
    });

  it("opens in production for a person at the panel or on a phone, and not for the command line", async () => {
    const [terminal, phone] = [await panel.sessionToken(), await panel.sessionToken("mobile")];
    const { tasks } = await panel.must<ConsoleInfo>("GET", `${WEB}/console`);
    const service = `shop/web?task=${tasks[0]?.id}&program=sh`;
    // Nobody has declared anything: all is as it was.
    expect([await opened(terminal, service), await opened(terminal, "host")]).toEqual([101, 101]);

    await panel.declare("web", "production");
    expect([await opened(terminal, service), await opened(terminal, "host")]).toEqual([403, 403]);
    expect([await opened(phone, service), await opened(phone, "host")]).toEqual([101, 101]);

    // The server's own undoes whatever holds programs back anywhere, and a service's only what is there.
    await panel.declare("web", "staging");
    await panel.turn(true);
    expect([await opened(terminal, service), await opened(terminal, "host")]).toEqual([101, 403]);
  });
});

describe("the editor of a box", () => {
  it("only reads once its box is in production, or beside something that is", async () => {
    await panel.must("POST", "/projects/shop/box", { name: "dev", preset: "static-site" });
    await panel.must("PUT", "/projects/shop/services/dev/box/ide", { enabled: true });
    const { token } = await panel.must<IssuedBoxIdeToken>(
      "POST",
      "/projects/shop/services/dev/box/ide/token",
      { expiresInHours: 24 },
    );
    const editor: Send = (method, path, body) =>
      call(context.app, `/api/v1/ide/shop/dev${path}`, {
        method,
        body,
        headers: { authorization: `Bearer ${token}` },
      });
    const workspace = boxWorkspaceDir(context.deps, { projectName: "shop", serviceName: "dev" });
    const file = join(workspace, "notes.txt");
    writeFileSync(file, "What visitors see");
    const write = async (content: string) => {
      const { body } = await editor<{ version: string }>("GET", "/file?path=notes.txt");
      return editor("PUT", "/file", { path: "notes.txt", content, version: body.version });
    };
    expect((await write("Changed")).status).toBe(200);

    for (const [name, environment, code] of [
      ["dev", "production", "production"],
      ["web", "production", "environment_not_set"],
    ] as const) {
      await panel.declare("dev", null);
      await panel.declare("web", null);
      await panel.declare(name, environment);
      expect(await refusalOf(write("Changed by a program"))).toEqual([403, code]);
      expect(await refusalOf(editor("DELETE", "/entry", { path: "public", recursive: true }))).toEqual([
        403,
        code,
      ]);
    }
    expect([readFileSync(file, "utf8"), existsSync(join(workspace, "public"))]).toEqual(["Changed", true]);

    await panel.declare("dev", "staging");
    expect((await write("Changed again")).status).toBe(200);
  });
});
