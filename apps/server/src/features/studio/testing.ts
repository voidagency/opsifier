import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createSecureServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { serve } from "@hono/node-server";
import type { ActionPage, StudioAppDetail, StudioGithubKey } from "@opsifier/contract";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { call, createTestContext, setupAdmin, TEST_ORIGIN, type TestContext } from "../../testing/harness";
import { makeCertificate } from "../certificates/testing";
import { basicAuthorization } from "./git-hosts";
import { forgetGithubToken } from "./relay";

/**
 * What the Studio's tests with a real git at each end stand on: a Git host of one's own, the panel's relay
 * between it and the project's folder as on a server, and the Studio's scripts run for real on that folder.
 */

export const hasTools =
  spawnSync("python3", ["--version"]).status === 0 &&
  existsSync(join(spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout.trim(), "git-http-backend"));

export const PANEL = "https://panel.example.com";
const HOST = "git.example.com";
export const ROBOT = { username: "robot", token: "glpat-0123456789-only-the-panel-has-it" };
export const KEYS = "/settings/studio/github-keys";
const MODEL_PATH = "/projects/lovable/services/openhands";
/** Git as a fresh container has it: no one's own settings, signing or hooks. */
export const gitAlone: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  HOME: "/nonexistent",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Agent",
  GIT_AUTHOR_EMAIL: "agent@example.test",
  GIT_COMMITTER_NAME: "Agent",
  GIT_COMMITTER_EMAIL: "agent@example.test",
};

export interface Ran {
  code: number;
  out: string;
  err: string;
}

/** Never blocks: the panel and the Git host answer from this very process. */
export function run(command: string, args: string[], env: NodeJS.ProcessEnv, input = ""): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(command, args, { env });
    let out = "";
    let err = "";
    child.stdout?.on("data", (chunk) => {
      out += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      err += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, out, err }));
    // A program may end before it reads what it was sent: how it ended says all there is to say.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });
}

export interface GitBed {
  context: TestContext;
  cookie: string;
  /** Where everything is on this machine: `projects`, `host` and what a colleague works in, `seed`. */
  root: string;
  /** The Git host's name and port. */
  host: string;
  panelPort: number;
  /** What the Git host was asked, and with what. */
  asked: Array<{ method: string; path: string; authorization: string | undefined }>;
  /** Whether the host lets everybody read, and what it makes of a token. */
  rules: { readable: boolean; writable: boolean };
}

/** The bed of the test that runs, made anew before each. */
export const bed = {} as GitBed;
let servers: Array<Server | ReturnType<typeof serve>>;

export const api = <T = unknown>(path: string, method = "GET", body?: unknown, as = bed.cookie) =>
  call<T>(bed.context.app, `/api/v1${path}`, { method, body, cookie: as, origin: TEST_ORIGIN });

/** The repository as its host keeps it. */
export const kept = (...args: string[]) =>
  spawnSync("git", ["-C", join(bed.root, "host/team/site.git"), ...args], {
    env: gitAlone,
    encoding: "utf8",
  }).stdout.trim();

function answerGit(request: IncomingMessage, response: ServerResponse): void {
  const url = new URL(request.url ?? "/", `http://${HOST}`);
  const { authorization } = request.headers;
  bed.asked.push({ method: request.method ?? "", path: `${url.pathname}${url.search}`, authorization });
  const writes = url.href.includes("git-receive-pack");
  const known = authorization === basicAuthorization(ROBOT);
  if (!known && (writes || !bed.rules.readable)) {
    response.writeHead(401, { "www-authenticate": 'Basic realm="Git"' }).end("Sign in");
    return;
  }
  if (writes && !bed.rules.writable) {
    response.writeHead(403).end("Read only");
    return;
  }
  if (!url.pathname.includes(".git/")) {
    // As GitLab does for an address without its ending.
    const [path = "", rest = ""] = url.pathname.split("/info/refs");
    response.writeHead(301, { location: `${path}.git/info/refs${rest}${url.search}` }).end();
    return;
  }
  const backend = spawn("git", ["http-backend"], {
    env: {
      ...gitAlone,
      GIT_PROJECT_ROOT: join(bed.root, "host"),
      GIT_HTTP_EXPORT_ALL: "1",
      REMOTE_USER: ROBOT.username,
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers["content-type"] ?? "",
      HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
      GIT_PROTOCOL: String(request.headers["git-protocol"] ?? ""),
    },
  });
  request.pipe(backend.stdin);
  backend.stdin.on("error", () => undefined);
  const chunks: Buffer[] = [];
  backend.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  backend.on("close", () => {
    const said = Buffer.concat(chunks);
    const end = said.indexOf("\r\n\r\n");
    let status = 200;
    for (const line of said.toString("latin1", 0, end).split("\r\n")) {
      const [name = "", value = ""] = line.split(/:\s*/, 2);
      if (name.toLowerCase() === "status") {
        status = Number.parseInt(value, 10);
      } else {
        response.setHeader(name, value);
      }
    }
    response.writeHead(status).end(said.subarray(end + 4));
  });
}

const listening = (server: Server) =>
  new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });

/** Settings of git's own, given as a container's variables give them. */
function gitSettings(entries: Array<[string, string]>, from = 0): NodeJS.ProcessEnv {
  return Object.fromEntries([
    ["GIT_CONFIG_COUNT", String(from + entries.length)],
    ...entries.flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${from + index}`, key],
      [`GIT_CONFIG_VALUE_${from + index}`, value],
    ]),
  ]);
}

/** Where a container finds the Git host, which no name server knows. */
const network = (): Array<[string, string]> => [
  ["http.curloptResolve", `${bed.host}:127.0.0.1`],
  ["http.sslCAInfo", join(bed.root, "ca.pem")],
];

export const onDisk = (dir: unknown) => join(bed.root, String(dir));

/** The agent servers' containers: the Studio's scripts run there for real, on a folder of this machine. */
function runScripts(): void {
  bed.context.docker.execHandler = (options) => {
    const script = String(options.command[2]);
    if (options.command[0] !== "python3" || !/opsifier-(?:studio-(?:folder|look|sync) |copy-)/.test(script)) {
      return undefined;
    }
    return async (input: string) => {
      const request = JSON.parse(input) as { dir?: string };
      const env =
        options.service === "lovable_openhands" ? model() : await agent(options.service.replace("_", "/"));
      const { out, err } = await run(
        "python3",
        ["-c", script],
        env,
        JSON.stringify({ ...request, ...(request.dir === undefined ? {} : { dir: onDisk(request.dir) }) }),
      );
      return { output: `${out}${err}`, exitCode: 0 };
    };
  };
}

const model = (): NodeJS.ProcessEnv => ({
  ...gitAlone,
  // What a git may choose by itself one day: the panel reads the branches of a copy as plain files.
  GIT_DEFAULT_REF_FORMAT: "reftable",
  ...gitSettings(network()),
  TMPDIR: join(bed.root, "tmp"),
});

/** The variables of the project's own agent server, which is all it knows of the panel. */
export async function agent(at = "studio-site/agent"): Promise<NodeJS.ProcessEnv> {
  const [project, service] = at.split("/");
  const revealed = await api<{ env: string }>(
    `/projects/${project}/services/${service}/environment/reveal`,
    "POST",
    {},
  );
  const variables = Object.fromEntries(
    revealed.body.env
      .split("\n")
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])
      .map(([name = "", value = ""]) => [name, value.replaceAll(PANEL, `http://127.0.0.1:${bed.panelPort}`)]),
  );
  // The name of a setting can hold the panel's address too.
  return { ...gitAlone, ...variables };
}

export async function settle(): Promise<void> {
  await vi.waitFor(
    async () => {
      const { body } = await api<ActionPage>("/actions?limit=100");
      expect(body.items.filter(({ status }) => status === "queued" || status === "running")).toEqual([]);
    },
    { timeout: 20_000, interval: 20 },
  );
}

/** Makes the bed before each test of the file that calls it, and undoes it after. */
export function useGitBed(): void {
  beforeEach(setUp);
  afterEach(tearDown);
}

async function setUp(): Promise<void> {
  bed.root = mkdtempSync(join(tmpdir(), "opsifier-relay-"));
  bed.asked = [];
  bed.rules = { readable: false, writable: true };
  servers = [];
  mkdirSync(join(bed.root, "projects"), { recursive: true });
  mkdirSync(join(bed.root, "tmp"));
  const certificate = makeCertificate({ names: [HOST], authority: true });
  writeFileSync(join(bed.root, "ca.pem"), certificate.certificate);
  const secure = createSecureServer({ cert: certificate.certificate, key: certificate.key }, answerGit);
  const open = createServer(answerGit);
  bed.host = `${HOST}:${await listening(secure)}`;
  const openPort = await listening(open);

  const seed = join(bed.root, "seed");
  for (const args of [
    ["init", "-q", "--bare", "-b", "main", join(bed.root, "host/team/site.git")],
    ["-C", join(bed.root, "host/team/site.git"), "config", "receive.advertisePushOptions", "true"],
    ["init", "-q", "-b", "main", seed],
  ]) {
    spawnSync("git", args, { env: gitAlone });
  }
  writeFileSync(join(seed, "package.json"), '{"devDependencies":{"vite":"8.3.7"}}\n');
  writeFileSync(join(seed, "index.html"), "<h1>One</h1>\n");
  elsewhere("First");

  bed.context = await createTestContext();
  bed.cookie = await setupAdmin(bed.context.app);
  forgetGithubToken();
  bed.panelPort = await new Promise<number>((resolve) => {
    servers.push(
      serve({ fetch: bed.context.app.fetch, hostname: "127.0.0.1", port: 0 }, ({ port }) => resolve(port)),
    );
  });
  servers.push(secure, open);
  // The panel's own requests to the host: over the same wire, without the certificate of a real one.
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((address, init) =>
    real(String(address).replace(`https://${bed.host}`, `http://127.0.0.1:${openPort}`), init),
  );

  await api("/projects", "POST", { name: "lovable" });
  await api("/projects/lovable/services", "POST", { name: "openhands" });
  await api("/server/panel-domain", "PUT", { customDomain: "panel.example.com", serveOnIp: true });
  await api(`${MODEL_PATH}/source`, "PUT", { image: "ghcr.io/openhands/agent-canvas:1.40.0" });
  for (const mount of [
    { type: "volume", name: "state", mountPath: "/home/openhands/.openhands" },
    { type: "bind", hostPath: "/srv/studio", mountPath: "/projects" },
  ]) {
    await api(`${MODEL_PATH}/storage/mounts`, "POST", mount);
  }
  await api(`${MODEL_PATH}/deploy`, "POST");
  await settle();
  await api("/settings/studio", "PUT", {
    enabled: true,
    agent: {
      project: "lovable",
      service: "openhands",
      url: "http://127.0.0.1:18000",
      keyFile: "/home/openhands/.openhands/agent-canvas/api-key.txt",
      projectsDir: "/projects",
    },
    previewSignIn: false,
    agentPerProject: true,
  });
  runScripts();
}

async function tearDown(): Promise<void> {
  vi.restoreAllMocks();
  await bed.context.close();
  for (const server of servers) {
    server.close();
  }
  rmSync(bed.root, { recursive: true, force: true });
}

/** Somebody else's change, pushed to the host from another computer. */
export function elsewhere(subject: string, files: Record<string, string> = {}, branch = "main"): void {
  const seed = join(bed.root, "seed");
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(seed, file)), { recursive: true });
    writeFileSync(join(seed, file), text);
  }
  const git = (...args: string[]) => {
    const { status, stderr } = spawnSync("git", ["-C", seed, ...args], { env: gitAlone, encoding: "utf8" });
    if (status !== 0) {
      throw new Error(`git ${args.join(" ")}: ${stderr}`);
    }
  };
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", subject);
  git("push", "-q", join(bed.root, "host/team/site.git"), `HEAD:refs/heads/${branch}`);
}

export const addKey = (owner = "team", more: Record<string, unknown> = {}) =>
  api<StudioGithubKey>(KEYS, "POST", { host: bed.host, owner, ...ROBOT, ...more });

export async function addProject(body: Record<string, unknown> = {}) {
  const added = await api<StudioAppDetail>("/studio/projects", "POST", {
    repository: `https://${bed.host}/team/site`,
    ...body,
  });
  if (added.status === 201) {
    await settle();
  }
  return added;
}
