import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import {
  type ActionDetail,
  type ActionEntry,
  type ActionPage,
  type ActionStreamEvent,
  actionTopic,
  type ConsoleInfo,
  dockerEventsTopic,
  nodeTopic,
  parseNodeTopic,
  type ServiceLogEvent,
  serviceLogsTopic,
  serviceMetricsTopic,
  servicesMetricsTopic,
  systemLogsTopic,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { CLOSE_SESSION_ENDED, REALTIME_PATH } from "../../core/realtime";
import {
  apiErrorOf,
  authPost,
  call,
  setupAdmin,
  signInMember,
  socketHandshake,
  type TestContext,
} from "../../testing/harness";
import {
  as,
  joinNode,
  type SimulatedSsh,
  startPanel,
  type TestEngine,
  until,
  waitForNode,
} from "../../testing/nodes";

let context: TestContext;
let ssh: SimulatedSsh;
let admin: string;
let engine: TestEngine;
let server: ReturnType<typeof serve>;
let port: number;
const sockets: WebSocket[] = [];

const SHOP = "/api/v1/projects/shop";
const FRONT = `${SHOP}/services/web`;
const LOGS = serviceLogsTopic("shop", "web");

interface Frame {
  t: string;
  topic?: string;
  payload?: unknown;
  code?: number | null;
}

const get = <T = unknown>(path: string, cookie = admin) => call<T>(context.app, path, as(cookie));
const send = <T = unknown>(method: string, path: string, body?: unknown, cookie = admin) =>
  call<T>(context.app, path, { ...as(cookie), method, body });
const soon = (condition: () => boolean) => until(async () => condition(), Boolean);

function open(path = REALTIME_PATH, cookie = admin): WebSocket {
  const handshake = socketHandshake({ Origin: `http://127.0.0.1:${port}`, Cookie: cookie });
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, handshake.protocols, {
    headers: handshake.headers,
  });
  socket.on("error", () => {});
  sockets.push(socket);
  return socket;
}

const outcome = (socket: WebSocket) =>
  new Promise<number>((resolve) => {
    socket.once("open", () => resolve(101));
    socket.once("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0));
    socket.once("error", () => resolve(0));
  });

/** Listens to topics as a page does, and keeps what comes. */
async function listen(topics: readonly string[], cookie = admin) {
  const socket = open(REALTIME_PATH, cookie);
  const frames: Frame[] = [];
  socket.on("message", (data) => frames.push(JSON.parse(data.toString()) as Frame));
  expect(await outcome(socket)).toBe(101);
  const say = (t: "sub" | "unsub", topic: string) => socket.send(JSON.stringify({ t, topic }));
  for (const topic of topics) {
    say("sub", topic);
  }
  const of = <T>(topic: string) =>
    frames.filter((frame) => frame.topic === topic).map((frame) => frame.payload as T);
  const lines = () =>
    of<ServiceLogEvent>(LOGS).flatMap((event) =>
      event.kind === "snapshot" || event.kind === "lines" ? event.lines.map(({ line }) => line) : [],
    );
  return { socket, frames, of, lines, say };
}

/** Whoever it is, what they listen to on this server goes on: a frame here says nothing was held up. */
const print = (line: string) => engine.context.docker.writeLog("shop_web", line);
const watching = (topic: string) => engine.context.deps.realtime.subscriberCount(topic);

const finished = (id: string) =>
  until(
    async () => (await get<ActionDetail>(`/api/v1/actions/${id}`)).body,
    ({ status }) => status !== "queued" && status !== "running",
  );

beforeEach(async () => {
  ({ context, ssh } = await startPanel());
  admin = await setupAdmin(context.app);
  server = serve({ fetch: context.app.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  port = (server.address() as AddressInfo).port;
  context.deps.realtime.attach(server);
  engine = await joinNode({ context, ssh }, admin, "front", undefined, {
    env: { OPSIFIER_HELPER_IMAGE: "busybox:1.37" },
  });
  await send("POST", "/api/v1/projects", { name: "shop" });
  await send("POST", `${SHOP}/services`, { name: "web", node: "front" });
  await send("PUT", `${FRONT}/source`, { type: "image", image: "nginx:1.27" });
  const { body } = await send<ActionEntry>("POST", `${FRONT}/deploy`, {});
  expect((await finished(body.id)).status).toBe("succeeded");
});

afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    socket.terminate();
  }
  context.deps.realtime.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await context.close();
  await engine.close();
});

const cutOff = async () => {
  const there = ssh.servers.get("203.0.113.7");
  ssh.servers.delete("203.0.113.7");
  ssh.cut("203.0.113.7");
  await waitForNode(context, admin, "front", "unreachable");
  return async () => {
    if (there !== undefined) {
      ssh.servers.set("203.0.113.7", there);
    }
    await waitForNode(context, admin, "front", "connected");
  };
};

describe("listening to what happens on a node", () => {
  it("brings the logs and the figures of its services, over one connection for both", async () => {
    const page = await listen([LOGS, serviceMetricsTopic("shop", "web")]);
    await soon(() => watching(LOGS) === 1);
    print("a line from the node");
    await soon(() => page.lines().includes("a line from the node"));
    await soon(() => page.of(serviceMetricsTopic("shop", "web")).length > 0);

    page.say("unsub", LOGS);
    await soon(() => watching(LOGS) === 0);
    expect(watching(serviceMetricsTopic("shop", "web"))).toBe(1);
    page.socket.close();
    await soon(() => watching(serviceMetricsTopic("shop", "web")) === 0);
  });

  it("catches up each one who comes later", async () => {
    await listen([LOGS]);
    await soon(() => watching(LOGS) === 1);
    print("before they came");
    const later = await listen([LOGS]);
    await soon(() => later.lines().includes("before they came"));
  });

  it("brings what an Action prints there as it runs", async () => {
    // It waits until somebody listens: on a busy machine it could be over before that, with nothing left to say.
    const { docker } = engine.context;
    const update = docker.updateService.bind(docker);
    let goOn = () => {};
    const heard = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    docker.updateService = (...args) => heard.then(() => update(...args));

    const { body } = await send<ActionEntry>("POST", `${FRONT}/restart`);
    const page = await listen([actionTopic(body.id)]);
    await soon(() => watching(actionTopic(body.id)) === 1);
    goOn();
    await finished(body.id);
    await soon(() => page.of<ActionStreamEvent>(actionTopic(body.id)).some(({ kind }) => kind === "log"));
  });

  it("goes on by itself once a lost link is back, from a fresh start", async () => {
    const page = await listen([LOGS]);
    await soon(() => page.lines().length > 0);
    const comeBack = await cutOff();
    const before = page.of<ServiceLogEvent>(LOGS).filter(({ kind }) => kind === "snapshot").length;
    print("while nobody could hear");
    await comeBack();
    await soon(() => page.lines().includes("while nobody could hear"));
    const after = page.of<ServiceLogEvent>(LOGS).filter(({ kind }) => kind === "snapshot").length;
    expect(after).toBeGreaterThan(before);
    expect(page.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("is held to the rights of each, as they are now", async () => {
    const viewer = await signInMember(context.app, admin, "view@example.com", [
      { project: "shop", role: "viewer" },
    ]);
    const seen = await listen([LOGS, serviceMetricsTopic("shop", "web")], viewer);
    await soon(() => seen.of(serviceMetricsTopic("shop", "web")).length > 0);
    expect(seen.of(LOGS)).toEqual([]);

    const operator = await signInMember(context.app, admin, "run@example.com", [
      { project: "shop", role: "operator" },
    ]);
    const running = await listen([LOGS], operator);
    await soon(() => watching(LOGS) === 1);
    const id = context.deps.db.$client
      .prepare("SELECT id FROM users WHERE email = 'run@example.com'")
      .pluck()
      .get();
    context.deps.db.$client.prepare("DELETE FROM project_members WHERE user_id = ?").run(id);
    print("no longer theirs to read");
    const page = await listen([LOGS]);
    await soon(() => page.lines().includes("no longer theirs to read"));
    expect(running.lines()).not.toContain("no longer theirs to read");
  });

  it("is, for a whole server, asked for by the node's name, and only by an administrator", async () => {
    const events = nodeTopic("front", dockerEventsTopic);
    const proxy = nodeTopic("front", systemLogsTopic("proxy"));
    const figures = nodeTopic("front", servicesMetricsTopic);
    expect([events, proxy]).toEqual(["node:front/docker-events", "node:front/system-logs/proxy"]);
    const others = ["node:front/actions", "node:front/service-logs/shop/web", "node:nowhere/docker-events"];
    const page = await listen([events, proxy, figures, ...others]);
    await soon(() => page.of(figures).length > 0 && watching(dockerEventsTopic) === 1);
    engine.context.docker.emitEvent({ type: "container", action: "start", actorId: "abc" });
    await soon(() => page.of(events).length > 1);
    expect(page.of<{ services: unknown[] }>(figures)[0]?.services).toHaveLength(1);
    expect(others.flatMap((topic) => page.of(topic))).toEqual([]);
    expect(watching("actions")).toBe(0);

    const maintainer = await signInMember(context.app, admin, "keep@example.com", [
      { project: "shop", role: "maintainer" },
    ]);
    const member = await listen([events, figures, LOGS], maintainer);
    await soon(() => member.lines().length > 0);
    expect(member.frames.every(({ topic }) => topic === LOGS)).toBe(true);
  });

  it("names the topics of a node in a way that reads back", () => {
    for (const topic of [dockerEventsTopic, servicesMetricsTopic, systemLogsTopic("panel")]) {
      expect(parseNodeTopic(nodeTopic("front", topic))).toEqual({ node: "front", topic });
    }
    expect(parseNodeTopic(LOGS)).toBeNull();
    expect(parseNodeTopic("node:front")).toBeNull();
  });
});

describe("a console in a service of a node", () => {
  const PATH = "/api/v1/terminal/shop/web";
  const taskOf = async () =>
    (
      await until(
        async () => (await get<ConsoleInfo>(`${FRONT}/console`)).body,
        ({ tasks }) => tasks?.[0] !== undefined,
      )
    ).tasks[0]?.id ?? "";

  async function shell(query: string, cookie = admin, path = PATH) {
    const socket = open(`${path}?${query}`, cookie);
    const frames: Frame[] = [];
    const output: string[] = [];
    socket.on("message", (data, isBinary) => {
      if (isBinary) {
        output.push(data.toString());
      } else {
        frames.push(JSON.parse(data.toString()) as Frame);
      }
    });
    const closed = new Promise<number>((resolve) => socket.once("close", (code) => resolve(code)));
    return { socket, frames, closed, text: () => output.join(""), status: await outcome(socket) };
  }

  it("is the same as anywhere, and on record under the name of whoever opened it", async () => {
    const maintainer = await signInMember(context.app, admin, "keep@example.com", [
      { project: "shop", role: "maintainer" },
    ]);
    const { socket, frames, text, closed, status } = await shell(
      `task=${await taskOf()}&program=sh&cols=120&rows=40`,
      maintainer,
    );
    expect(status).toBe(101);
    await soon(() => frames.some(({ t }) => t === "ready"));
    expect(engine.context.docker.execs.at(-1)?.options.consoleSize).toEqual({ columns: 120, rows: 40 });
    socket.send(Buffer.from("echo hi\n"), { binary: true });
    await soon(() => text().includes("fake: echo hi"));
    socket.send(JSON.stringify({ t: "resize", cols: 132, rows: 43 }));
    await soon(() => (engine.context.docker.execs.at(-1)?.resizes.length ?? 0) > 0);

    socket.send(Buffer.from("exit\n"), { binary: true });
    expect(await closed).toBe(1000);
    expect(frames.at(-1)).toEqual({ t: "exit", code: 0 });
    const record = await until(
      async () => (await get<ActionPage>("/api/v1/actions?type=service.console")).body.items[0],
      (entry) => entry !== undefined,
    );
    expect(record).toMatchObject({ node: "front", serviceName: "web", actorEmail: "keep@example.com" });
  });

  it("is refused here to whoever has no right to one, and by the node for its own reasons", async () => {
    const task = await taskOf();
    const operator = await signInMember(context.app, admin, "run@example.com", [
      { project: "shop", role: "operator" },
    ]);
    const stranger = await signInMember(context.app, admin, "no@example.com", []);
    expect((await shell(`task=${task}&program=sh`, operator)).status).toBe(403);
    expect((await shell(`task=${task}&program=sh`, stranger)).status).toBe(404);
    expect((await shell(`task=${task}&script=nothing`)).status).toBe(404);
    expect((await shell("program=sh")).status).toBe(400);
    // What is offered is tried first, with no terminal. No shell was opened for any of them.
    expect(engine.context.docker.execs.filter(({ options }) => options.tty === true)).toEqual([]);
    await cutOff();
    expect((await shell(`task=${task}&program=sh`)).status).toBe(503);
  });

  it("ends there when its session ends here, or its tab closes", async () => {
    const task = await taskOf();
    const closing = await shell(`task=${task}&program=sh`);
    await soon(() => closing.frames.some(({ t }) => t === "ready"));
    closing.socket.terminate();
    await soon(() => engine.context.docker.execs.at(-1)?.terminated === true);

    const second = await signInMember(context.app, admin, "keep@example.com", [
      { project: "shop", role: "maintainer" },
    ]);
    const leaving = await shell(`task=${task}&program=sh`, second);
    await soon(() => leaving.frames.some(({ t }) => t === "ready"));
    await authPost(context.app, "logout", undefined, second);
    expect(await leaving.closed).toBe(CLOSE_SESSION_ENDED);
    await soon(() => engine.context.docker.execs.at(-1)?.terminated === true);
  });

  it("is lost with the link, and says so", async () => {
    const { frames, closed } = await shell(`task=${await taskOf()}&program=sh`);
    await soon(() => frames.some(({ t }) => t === "ready"));
    await cutOff();
    expect(await closed).toBe(1011);
    await soon(() => engine.context.docker.execs.at(-1)?.terminated === true);
  });

  it("opens on the server itself for whoever has this server's shell", async () => {
    const path = "/api/v1/nodes/front/terminal/host";
    const own = await shell("", admin, path);
    expect(own.status).toBe(101);
    await soon(() => own.frames.some(({ t }) => t === "ready"));
    expect(engine.context.docker.helpers.at(-1)).toMatchObject({ hostPid: true });
    expect(context.docker.helpers.some((helper) => helper.hostPid === true)).toBe(false);

    const member = await signInMember(context.app, admin, "keep@example.com", [
      { project: "shop", role: "maintainer" },
    ]);
    expect((await shell("", member, path)).status).toBe(403);
    expect((await shell("", admin, "/api/v1/nodes/nowhere/terminal/host")).status).toBe(404);
    const missing = await get("/api/v1/nodes/nowhere");
    expect(apiErrorOf(missing).code).toBe("node_not_found");
  });
});
