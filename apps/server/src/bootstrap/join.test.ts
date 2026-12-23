import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NodeCommand } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeDriver, type SwarmServiceSpec } from "../core/docker";
import { keysFile } from "../core/link";
import { FakeTools } from "../core/tools";
import { call, createTestContext, listenOnLoopback, setupAdmin, type TestContext } from "../testing/harness";
import {
  as,
  makeLinkFolder,
  nodeOf,
  type SimulatedSsh,
  startEngine,
  startPanel,
  type TestEngine,
  until,
} from "../testing/nodes";
import { describeSetup } from "./cli";
import { describeJoin, hasNodeData, type JoinOptions, runJoin } from "./join";
import { runSetup, type SetupDeps, SetupError } from "./setup";
import { nodeLinkOf, PANEL_SWARM_SERVICE, panelServiceSpec } from "./specs";

const IMAGE = "ghcr.io/example/opsifier:1.0.0";
/** Where the test's requests come from, as the panel sees them. */
const HERE = "127.0.0.1";

let panel: TestContext;
let ssh: SimulatedSsh;
let admin: string;
let origin: { url: string; close: () => Promise<void> };
let docker: FakeDriver;
let dataDir: string;
let folder: ReturnType<typeof makeLinkFolder>;
let log: string[];
const cleanUp: Array<() => Promise<void> | void> = [];

beforeEach(async () => {
  ({ context: panel, ssh } = await startPanel());
  admin = await setupAdmin(panel.app);
  origin = await listenOnLoopback(panel.app);
  docker = new FakeDriver({ swarmActive: false, tickMs: 1 });
  dataDir = mkdtempSync(join(tmpdir(), "opsifier-join-"));
  folder = makeLinkFolder();
  log = [];
  const timer = setInterval(() => docker.advance(8), 1);
  cleanUp.push(() => clearInterval(timer));
});

afterEach(async () => {
  await panel.close();
  for (const undo of cleanUp.splice(0)) {
    await undo();
  }
  await origin.close();
  folder.remove();
  rmSync(dataDir, { recursive: true, force: true });
});

const setupDeps = (): SetupDeps => ({
  docker,
  tools: new FakeTools(),
  dockerEnv: {},
  dataDir,
  setupTokenFile: join(dataDir, "setup-token"),
  log: (line) => log.push(line),
  timing: { pollMs: 1, startupMs: 2000, tokenWaitMs: 20, lockStaleMs: 60_000, proxySettleMs: 0 },
  isPortTaken: async () => false,
});

async function addNode(name = "front"): Promise<{ address: string; id: string }> {
  const { body } = await call<NodeCommand>(panel.app, "/api/v1/nodes", { ...as(admin), body: { name } });
  const path = /--join 'https?:\/\/[^/]+(\/join\/[^']+)'/.exec(body.command)?.[1];
  return { address: `${origin.url}${path}`, id: body.node.id };
}

const run = (address: string, change: Partial<JoinOptions> = {}) =>
  runJoin(
    {
      force: false,
      image: IMAGE,
      address,
      sshPort: 22,
      hostKeys: ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIF9kZXZpbnRlcm9wdGlvbmFsa2V5Zm9ydGVzdHMx"],
      addresses: ["10.0.0.4"],
      ...change,
    },
    {
      ...setupDeps(),
      databaseFile: join(dataDir, "opsifier.db"),
      socket: folder.socket,
      version: panel.deps.config.version,
      joinTiming: { pollMs: 5, engineMs: 3000, connectMs: 800 },
    },
  );

/** Stands in for the daemon: starts the engine that setup described, once it has. */
async function startWhatSetupMade(): Promise<TestEngine> {
  const spec = await until(
    async () => (await docker.listServices()).find(({ name }) => name === PANEL_SWARM_SERVICE)?.spec,
    (found) => found !== undefined && nodeLinkOf(found) !== null,
  );
  const engine = await startEngine(nodeLinkOf(spec as SwarmServiceSpec)?.nodeId ?? "", {}, folder);
  cleanUp.push(() => engine.close());
  return engine;
}

describe("joining a panel", () => {
  it("lets the panel's key in, sets an engine up and waits for the panel to come through", async () => {
    const { address, id } = await addNode();
    const joining = run(address);
    const engine = await startWhatSetupMade();
    ssh.servers.set("10.0.0.4", {
      ...engine.server,
      hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIF9kZXZpbnRlcm9wdGlvbmFsa2V5Zm9ydGVzdHMx",
    });

    const result = await joining;
    expect(result).toEqual({ node: "front", panel: origin.url, state: "connected", problem: null });
    expect(describeJoin(result, 22)[0]).toBe(`front is connected to ${origin.url}.`);
    expect(await nodeOf(panel, admin, "front")).toMatchObject({
      status: "connected",
      details: { address: "10.0.0.4", port: 22 },
    });

    const spec = (await docker.inspectService(PANEL_SWARM_SERVICE))?.spec as SwarmServiceSpec;
    expect(nodeLinkOf(spec)).toEqual({ socket: folder.socket, nodeId: id });
    // Nothing of it is reached from outside but through that socket.
    expect(spec.EndpointSpec?.Ports ?? []).toEqual([]);
    expect(spec.TaskTemplate.ContainerSpec.Mounts?.map((mount) => mount.Source)).toEqual([
      "/var/run/docker.sock",
      dataDir,
      folder.socket.replace(/\/api\.sock$/, ""),
    ]);

    const [line] = readFileSync(keysFile(folder.socket), "utf8").split("\n");
    expect(line).toMatch(
      /^restrict,port-forwarding,permitopen="\[\/.+\/api\.sock\]:\*",permitlisten="127\.0\.0\.1:1",command="\/bin\/false" ssh-ed25519 \S+ opsifier-panel$/,
    );
    expect(statSync(keysFile(folder.socket)).mode & 0o777).toBe(0o640);
    // The code of the command is a secret: nothing that is printed or left behind holds it.
    const secret = address.split("#")[1] as string;
    expect(log.join("\n")).not.toContain(secret);
    expect(JSON.stringify(spec)).not.toContain(secret);

    // Its data is a node's from then on: back on another server, it is to be given back to its panel.
    expect(hasNodeData(engine.context.deps.config.databaseFile)).toBe(true);
    expect(hasNodeData(panel.deps.config.databaseFile)).toBe(false);
    expect(hasNodeData(join(dataDir, "nothing.db"))).toBe(false);
  });

  it("is what to do with a node's backup once it is back, before making it a panel of its own", () => {
    const urls = ["http://10.0.0.4:3000/setup?token=x"];
    expect(describeSetup(urls, true, true)[1]).toMatch(
      /^This server was a node\. .*Settings, Nodes, and run it here\.$/,
    );
    expect(describeSetup(urls, true, true).at(-1)).toBe(`  ${urls[0]}`);
    expect(describeSetup(urls, true).join("\n")).not.toContain("node");
    expect(describeSetup([], true, true).at(-1)).toMatch(/could not be worked out/);
  });

  it("says what is in the way when the panel can't come through", async () => {
    const { address } = await addNode();
    const joining = run(address, { sshPort: 2222 });
    await startWhatSetupMade();

    const result = await joining;
    expect(result.state).toBe("pending");
    expect(result.problem?.code).toBe("no_answer");
    const said = describeJoin(result, 2222).join("\n");
    expect(said).toContain("not connected to it yet");
    expect(said).toContain("SSH port, 2222");
    expect(said).toContain("Connection refused");
    expect(said).toContain("nothing has to be run again here");
    expect(ssh.attempts).toContain("10.0.0.4:2222");
    expect(ssh.attempts.some((attempt) => attempt.startsWith(HERE))).toBe(false);
  });

  it("changes nothing for a command that no longer works, or that is not one", async () => {
    const { address } = await addNode();
    panel.advance(61 * 60_000);
    await expect(run(address)).rejects.toThrow("This command has expired");
    await expect(run(`${origin.url}/join/nothing`)).rejects.toThrow("Copy the whole command again");
    await expect(run(address.replace(/#.*/, `#${"A".repeat(43)}`))).rejects.toThrow(SetupError);
    expect(await docker.swarmInfo()).toMatchObject({ state: "inactive" });
  });

  it("changes nothing on a second server that runs the same command", async () => {
    const { address } = await addNode();
    const joining = run(address);
    const engine = await startWhatSetupMade();
    const elsewhere = makeLinkFolder();
    cleanUp.push(() => elsewhere.remove());
    const theirs = new FakeDriver({ swarmActive: false, tickMs: 1 });
    await expect(
      runJoin(
        {
          force: false,
          image: IMAGE,
          address,
          sshPort: 22,
          hostKeys: ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEFub3RoZXJzZXJ2ZXJzaWRlbnRpdHlmb3J0ZXN0cz"],
          addresses: ["10.0.0.5"],
        },
        {
          ...setupDeps(),
          docker: theirs,
          databaseFile: join(dataDir, "nothing.db"),
          socket: elsewhere.socket,
          version: panel.deps.config.version,
        },
      ),
    ).rejects.toThrow("Another server has already used this command");
    expect(await theirs.swarmInfo()).toMatchObject({ state: "inactive" });
    expect(() => readFileSync(keysFile(elsewhere.socket))).toThrow();

    ssh.servers.set("10.0.0.4", {
      ...engine.server,
      hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIF9kZXZpbnRlcm9wdGlvbmFsa2V5Zm9ydGVzdHMx",
    });
    expect((await joining).state).toBe("connected");
  });

  it("changes nothing when the server's own identity can't be read", async () => {
    const { address } = await addNode();
    await expect(run(address, { hostKeys: [] })).rejects.toThrow("identities could not be read");
    expect(await docker.swarmInfo()).toMatchObject({ state: "inactive" });
    expect(() => readFileSync(keysFile(folder.socket))).toThrow();
  });

  it("does not take the word of something that has not the code", async () => {
    const { address } = await addNode();
    const { Hono } = await import("hono");
    const impostor = new Hono();
    impostor.all("*", async (c) => {
      const { nonce } = (await c.req.json()) as { nonce: string };
      return c.json({
        nonce,
        body: JSON.stringify({ node: { id: "x", name: "x" } }),
        signature: "A".repeat(43),
      });
    });
    const server = await listenOnLoopback(impostor as never);
    cleanUp.push(() => server.close());
    await expect(run(address.replace(origin.url, server.url))).rejects.toThrow(
      "does not carry the command's signature",
    );
    expect(await docker.swarmInfo()).toMatchObject({ state: "inactive" });
  });

  it("leaves a panel with accounts of its own alone", async () => {
    const other = await createTestContext();
    cleanUp.push(() => other.close());
    await setupAdmin(other.app);
    const { address } = await addNode();
    await expect(
      runJoin(
        { force: false, image: IMAGE, address, sshPort: 22, hostKeys: [], addresses: [] },
        {
          ...setupDeps(),
          databaseFile: other.deps.config.databaseFile,
          socket: folder.socket,
          version: "1.0.0",
        },
      ),
    ).rejects.toThrow("already runs a panel with accounts of its own");
    expect(() => readFileSync(keysFile(folder.socket))).toThrow();
  });
});

describe("the role of a server", () => {
  const LINK = { socket: "/var/lib/opsifier-link/api.sock", nodeId: "abcdefghij" };
  const portsOf = (spec: SwarmServiceSpec | undefined) =>
    (spec?.EndpointSpec?.Ports ?? []).map((port) => port.PublishedPort);
  const specNow = async () => (await docker.inspectService(PANEL_SWARM_SERVICE))?.spec;

  it("stays a node when setup runs again, and changes nothing", async () => {
    const first = await runSetup({ force: false, image: IMAGE, link: LINK }, setupDeps());
    expect(first).toMatchObject({ link: LINK, urls: [], firstRun: false });
    const again = await runSetup({ force: false, image: IMAGE }, setupDeps());
    expect(again).toMatchObject({ link: LINK, changed: [] });
    expect(portsOf(await specNow())).toEqual([]);
  });

  it("becomes a panel of its own again, to be claimed like a new one", async () => {
    await runSetup({ force: false, image: IMAGE, link: LINK }, setupDeps());
    writeFileSync(join(dataDir, "setup-token"), `${"a".repeat(43)}\n`);
    const left = await runSetup({ force: false, image: IMAGE, link: null }, setupDeps());
    expect(left).toMatchObject({ link: null, firstRun: true, changed: [`updated ${PANEL_SWARM_SERVICE}`] });
    const spec = (await specNow()) as SwarmServiceSpec;
    expect(nodeLinkOf(spec)).toBeNull();
    expect(portsOf(spec)).toEqual([3000]);
    expect(spec.TaskTemplate.ContainerSpec.Mounts?.map((mount) => mount.Source)).toEqual([
      "/var/run/docker.sock",
      dataDir,
    ]);
  });

  it("gives up the panel's port when a panel nobody claimed becomes a node", async () => {
    await runSetup({ force: false, image: IMAGE }, setupDeps());
    expect(portsOf(await specNow())).toEqual([3000]);
    await runSetup({ force: false, image: IMAGE, link: LINK }, setupDeps());
    expect(portsOf(await specNow())).toEqual([]);
  });

  it("asks for the panel's port only where it is used", async () => {
    await runSetup({ force: false, image: IMAGE, link: LINK }, setupDeps());
    const taken = { ...setupDeps(), isPortTaken: async (port: number) => port === 3000 };
    await expect(runSetup({ force: false, image: IMAGE }, taken)).resolves.toMatchObject({ changed: [] });
    await expect(runSetup({ force: false, image: IMAGE, link: null }, taken)).rejects.toThrow("Port 3000");
    expect(nodeLinkOf((await specNow()) as SwarmServiceSpec)).toEqual(LINK);
  });

  it("describes a node's engine with its folder and no port", () => {
    const spec = panelServiceSpec({
      dataDir: "/var/lib/opsifier",
      image: IMAGE,
      networkId: "abc",
      trustedProxies: [],
      link: LINK,
    });
    expect(spec.TaskTemplate.ContainerSpec.Env).toEqual(
      expect.arrayContaining([`OPSIFIER_LINK_SOCKET=${LINK.socket}`, `OPSIFIER_NODE_ID=${LINK.nodeId}`]),
    );
    expect(spec.TaskTemplate.ContainerSpec.Mounts).toContainEqual({
      Type: "bind",
      Source: "/var/lib/opsifier-link",
      Target: "/var/lib/opsifier-link",
    });
    expect(spec.EndpointSpec?.Ports).toEqual([]);
  });
});
