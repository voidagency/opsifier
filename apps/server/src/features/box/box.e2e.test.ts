import { execFileSync } from "node:child_process";
import type { BoxDetail, BoxProcessesStatus } from "@opsifier/contract";
import { boxModuleIds, boxPresets } from "@opsifier/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { e2ePanel } from "../../testing/e2e-panel";
import { boxModuleFixtures } from "./box.fixtures";

/**
 * Every declared module and preset, built and run on a real daemon in a Docker-in-Docker sandbox,
 * through the panel's API. Each runtime costs its image: `-t` picks some. Run it against a panel using
 * the sandbox:
 *
 *   OPSIFIER_E2E=1 OPSIFIER_E2E_URL=http://127.0.0.1:3418 OPSIFIER_E2E_DOCKER_HOST=tcp://127.0.0.1:23818 \
 *   OPSIFIER_E2E_EMAIL=... OPSIFIER_E2E_PASSWORD=... \
 *   bunx vitest run apps/server/src/features/box/box.e2e.test.ts
 */
const enabled = process.env.OPSIFIER_E2E === "1";
const BASE = `${process.env.OPSIFIER_E2E_URL ?? "http://127.0.0.1:3418"}/api/v1`;
const DOCKER_HOST = process.env.OPSIFIER_E2E_DOCKER_HOST ?? "tcp://127.0.0.1:23818";

const POLL_MS = 500;
const SETTLE_TIMEOUT_MS = 120_000;
const FIXTURE_TIMEOUT_MS = 600_000;

const { api, signIn } = e2ePanel(BASE);

interface Finished {
  status: string;
  error: string | null;
  log: string;
}

async function waitForAction(id: string): Promise<Finished> {
  for (;;) {
    const action = await api<Finished>(`/actions/${id}`);
    if (action.status !== "queued" && action.status !== "running") {
      return action;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

const docker = (...args: string[]) =>
  execFileSync("docker", ["-H", DOCKER_HOST, ...args], { encoding: "utf8" }).trim();

const project = `e2e-box-${Date.now().toString(36)}`;
const servicePath = (name: string) => `/projects/${project}/services/${name}`;

async function deploy(name: string, body: { force?: boolean } = {}): Promise<Finished> {
  const action = await api<{ id: string }>(`${servicePath(name)}/deploy`, "POST", body);
  return waitForAction(action.id);
}

/** Issues an IDE token, so files can be written and read through what the editor itself uses. */
async function ide(name: string): Promise<{
  read: (path: string) => Promise<string | null>;
  write: (path: string, content: string) => Promise<void>;
}> {
  await api(`${servicePath(name)}/box/ide`, "PUT", { enabled: true });
  const { token } = await api<{ token: string }>(`${servicePath(name)}/box/ide/token`, "POST", {
    expiresInHours: 1,
  });
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const base = `${BASE}/ide/${project}/${name}`;
  return {
    read: async (path) => {
      const response = await fetch(`${base}/file?path=${encodeURIComponent(path)}`, { headers });
      return response.status === 200 ? ((await response.json()) as { content: string | null }).content : null;
    },
    write: async (path, content) => {
      const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : null;
      if (parent !== null) {
        await fetch(`${base}/directory`, { method: "POST", headers, body: JSON.stringify({ path: parent }) });
      }
      const response = await fetch(`${base}/file`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ path, content, version: null }),
      });
      if (!response.ok) {
        throw new Error(`Writing ${path}: ${response.status} ${await response.text()}`);
      }
    },
  };
}

const statusOf = (name: string) => api<BoxProcessesStatus>(`${servicePath(name)}/box/processes/status`);

async function until<T>(check: () => Promise<T | undefined>, what: string): Promise<T> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  for (;;) {
    const value = await check();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}.`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

function runningContainer(name: string): string {
  return docker(
    "ps",
    "--filter",
    `label=com.docker.swarm.service.name=${project}_${name}`,
    "--filter",
    "status=running",
    "--format",
    "{{.ID}}",
  );
}

/** What a box answers on its own port, asked from inside it. */
function answerOf(container: string, path: string): { status: number; body: string } {
  const script = 'curl -sS -w "\\n%{http_code}" "http://127.0.0.1:$PORT$0"';
  const output = docker("exec", container, "sh", "-c", script, path);
  const end = output.lastIndexOf("\n");
  return { status: Number(output.slice(end + 1)), body: output.slice(0, end) };
}

/** Tells how it was asked, with which limits, and whether the box's variables open its database. */
const PHP_PAGE = `<?php
$database = new PDO(
  sprintf("pgsql:host=%s;port=%s;dbname=%s", getenv("DB_HOST"), getenv("DB_PORT"), getenv("DB_NAME")),
  getenv("DB_USER"),
  getenv("DB_PASSWORD"),
);
echo json_encode([
  "script" => $_SERVER["SCRIPT_NAME"],
  "path" => $_SERVER["PATH_INFO"],
  "query" => $_SERVER["QUERY_STRING"],
  "limits" => array_map("ini_get", ["memory_limit", "upload_max_filesize", "post_max_size", "max_execution_time"]),
  "database" => $database->query("SELECT 1 + 1")->fetchColumn(),
]);
`;

describe.skipIf(!enabled)("a box, on real Docker", () => {
  beforeAll(async () => {
    await signIn();
    await api("/projects", "POST", { name: project });
  });

  afterAll(async () => {
    const { services } = await api<{ services: Array<{ name: string }> }>(`/projects/${project}`);
    for (const { name } of services) {
      const action = await api<{ id: string }>(servicePath(name), "DELETE", { confirm: name });
      await waitForAction(action.id);
    }
    await api(`/projects/${project}`, "DELETE", { confirm: project });
  }, FIXTURE_TIMEOUT_MS);

  it.each(boxModuleIds.map((id) => [id]))(
    "%s: builds, runs its process, restarts it and keeps its workspace",
    async (id) => {
      const fixture = boxModuleFixtures[id];
      const name = `fixture-${id}`;
      await api(`/projects/${project}/box`, "POST", { name, preset: null });
      await api(`${servicePath(name)}/box/modules`, "PUT", fixture.modules);
      await api(`${servicePath(name)}/box/processes`, "PUT", { processes: fixture.processes });
      const files = await ide(name);
      await files.write("kept.txt", `written before the first build of ${id}`);
      if (id === "nginx") {
        await files.write("public/hello.txt", "served by nginx\n");
      }

      const finished = await deploy(name);
      expect(finished).toMatchObject({ status: "succeeded", error: null });

      // Process: the module's own program wrote the proof, in the workspace.
      const proof = await until(
        async () => (await files.read(fixture.proofFile)) ?? undefined,
        "the proof file",
      );
      expect(proof).toBe(fixture.proofContent);
      const running = await statusOf(name);
      expect(running.reachable).toBe(true);
      expect(running.processes.find((process) => process.name === "web")?.state).toBe("running");

      // Restart: kill it from inside, and the supervisor brings it back.
      const container = runningContainer(name);
      const before = docker("exec", container, "/opt/opsifier/boxctl", "status")
        .split("\n")
        .find((line) => line.startsWith("web\t"));
      const pid = before?.split("\t")[2];
      docker("exec", container, "sh", "-c", `kill -9 ${pid}`);
      await until(async () => {
        const current = (await statusOf(name)).processes.find((process) => process.name === "web");
        return current?.state === "running" && current.restarts >= 1 ? current : undefined;
      }, "the process to come back");

      // Workspace: a forced rebuild replaces the image and leaves the files.
      const rebuilt = await deploy(name, { force: true });
      expect(rebuilt).toMatchObject({ status: "succeeded", error: null });
      expect(await files.read("kept.txt")).toBe(`written before the first build of ${id}`);
    },
    FIXTURE_TIMEOUT_MS,
  );

  it.each(boxPresets.map(({ id, starterFiles }) => [id, starterFiles] as const))(
    "the %s preset answers on its port, as it comes",
    async (id, starterFiles) => {
      const name = `preset-${id}`;
      await api(`/projects/${project}/box`, "POST", { name, preset: id });
      if (Object.keys(starterFiles).length === 0) {
        // This preset waits for a repository, so here is all of it.
        await (await ide(name)).write("web/index.php", '<?php echo "It works";');
      }
      expect(await deploy(name)).toMatchObject({ status: "succeeded", error: null });

      const container = runningContainer(name);
      const body = await until(async () => {
        const answer = answerOf(container, "/");
        return answer.status === 200 ? answer.body : undefined;
      }, "an answer");
      expect(body).toContain("It works");
    },
    FIXTURE_TIMEOUT_MS,
  );

  it(
    "serves a PHP site behind the web server, with the database made along with it",
    async () => {
      const name = "php";
      await api(`/projects/${project}/box`, "POST", {
        name,
        preset: "drupal",
        database: { engine: "postgres", name: "php-db" },
      });
      const { services } = await api<{
        services: Array<{ name: string; activeAction: { id: string } | null }>;
      }>(`/projects/${project}`);
      const database = services.find((service) => service.name === "php-db")?.activeAction;
      expect(await waitForAction(database?.id ?? "none")).toMatchObject({ status: "succeeded" });
      const files = await ide(name);
      await files.write("web/index.php", PHP_PAGE);
      await files.write("web/.env", "SECRET=kept");
      await files.write("web/.git/hook.php", '<?php echo "never run";');
      await files.write("web/robots.txt", "User-agent: *");
      expect(await deploy(name)).toMatchObject({ status: "succeeded", error: null });

      const container = runningContainer(name);
      const asked = { script: "/index.php", path: "", query: "", database: 2 };
      const limits = ["256M", "64M", "72M", "120"];
      await until(async () => (answerOf(container, "/").status === 200 ? true : undefined), "an answer");
      expect(JSON.parse(answerOf(container, "/").body)).toEqual({ ...asked, limits });
      expect(JSON.parse(answerOf(container, "/news/42?page=2").body)).toEqual({
        ...asked,
        limits,
        query: "page=2",
      });
      expect(JSON.parse(answerOf(container, "/index.php/news/42").body)).toEqual({
        ...asked,
        limits,
        path: "/news/42",
      });
      expect(answerOf(container, "/robots.txt")).toEqual({ status: 200, body: "User-agent: *" });
      for (const hidden of ["/.env", "/.git/hook.php", "/missing.php"]) {
        expect(answerOf(container, hidden).status, hidden).toBe(404);
      }
      const { processes } = await statusOf(name);
      expect(processes.map(({ name: process, state, restarts }) => [process, state, restarts])).toEqual([
        ["nginx", "running", 0],
        ["php-fpm", "running", 0],
      ]);
    },
    FIXTURE_TIMEOUT_MS,
  );

  it(
    "changes a runtime version and rebuilds, keeping files and configuration",
    async () => {
      const name = "upgrade";
      const fixture = boxModuleFixtures.node;
      await api(`/projects/${project}/box`, "POST", { name, preset: null });
      await api(`${servicePath(name)}/box/modules`, "PUT", { node: { version: "22" } });
      await api(`${servicePath(name)}/box/processes`, "PUT", { processes: fixture.processes });
      await api(`${servicePath(name)}/environment`, "PUT", { env: "KEEP_ME=yes" });
      const files = await ide(name);
      await files.write("notes.txt", "survive the upgrade");
      expect(await deploy(name)).toMatchObject({ status: "succeeded" });
      expect(await until(async () => (await files.read("node-proof")) ?? undefined, "the first proof")).toBe(
        "v22",
      );

      await api(`${servicePath(name)}/box/modules`, "PUT", { node: { version: "24" } });
      const pending = await api<BoxDetail>(`${servicePath(name)}/box`);
      expect(pending.pendingChanges).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: "upgrade", subject: "node" })]),
      );

      const finished = await deploy(name);
      expect(finished.status).toBe("succeeded");
      expect(finished.log).toContain("upgrade node: 22 -> 24");

      await until(
        async () => ((await files.read("node-proof")) === "v24" ? true : undefined),
        "the process to run on the new version",
      );
      expect(await files.read("notes.txt")).toBe("survive the upgrade");
      const container = runningContainer(name);
      expect(docker("exec", container, "printenv", "KEEP_ME")).toBe("yes");
      const history = await api<BoxDetail>(`${servicePath(name)}/box`);
      expect(history.history[0]).toMatchObject({ reason: "upgrade", status: "succeeded" });
    },
    FIXTURE_TIMEOUT_MS,
  );

  it(
    "fails a deployment on a failing hook and leaves what was running in place",
    async () => {
      const name = "hooks";
      await api(`/projects/${project}/box`, "POST", { name, preset: null });
      await api(`${servicePath(name)}/box/processes`, "PUT", {
        processes: [{ name: "web", command: "sleep 3600" }],
      });
      await api(`${servicePath(name)}/box/hooks`, "PUT", { build: "", start: "echo started-ok" });
      expect(await deploy(name)).toMatchObject({ status: "succeeded" });
      const running = runningContainer(name);

      await api(`${servicePath(name)}/box/hooks`, "PUT", { build: "exit 7", start: "" });
      const failedBuild = await deploy(name);
      expect(failedBuild.status).toBe("failed");
      expect(failedBuild.error).toContain("The build hook failed");
      expect(runningContainer(name)).toBe(running);

      await api(`${servicePath(name)}/box/hooks`, "PUT", { build: "", start: "exit 5" });
      const failedStart = await deploy(name);
      expect(failedStart.status).toBe("failed");
      expect(failedStart.error).toContain("The start hook failed");
      // The new task never came up, so the old configuration was put back.
      await until(
        async () => (runningContainer(name) !== "" ? true : undefined),
        "the old version to return",
      );
      const detail = await api<BoxDetail>(`${servicePath(name)}/box`);
      expect(detail.history[0]).toMatchObject({ status: "failed" });
    },
    FIXTURE_TIMEOUT_MS,
  );

  it(
    "cancels a build without touching what is running",
    async () => {
      const name = "cancel";
      await api(`/projects/${project}/box`, "POST", { name, preset: null });
      await api(`${servicePath(name)}/box/processes`, "PUT", {
        processes: [{ name: "web", command: "sleep 3600" }],
      });
      expect(await deploy(name)).toMatchObject({ status: "succeeded" });
      const running = runningContainer(name);

      await api(`${servicePath(name)}/box/hooks`, "PUT", { build: "sleep 300", start: "" });
      const action = await api<{ id: string }>(`${servicePath(name)}/deploy`, "POST", {});
      await until(async () => {
        const current = await api<{ log: string }>(`/actions/${action.id}`);
        return current.log.includes("/opt/opsifier/hooks/build") ? true : undefined;
      }, "the build hook to start");
      await api(`/actions/${action.id}/cancel`, "POST", {});

      expect(await waitForAction(action.id)).toMatchObject({ status: "cancelled" });
      expect(runningContainer(name)).toBe(running);
      expect((await api<BoxDetail>(`${servicePath(name)}/box`)).history[0]).toMatchObject({
        status: "cancelled",
      });
    },
    FIXTURE_TIMEOUT_MS,
  );
});
