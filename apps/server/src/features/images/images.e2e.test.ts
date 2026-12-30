import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageBuild, ImageBuilderList, ImageTagList } from "@opsifier/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { e2ePanel } from "../../testing/e2e-panel";
import { BUILDER, BUILDER_CONTAINER, BUILDKIT_IMAGE } from "./builder";

/**
 * An image built for real: a panel whose Docker is a sandbox of its own, a repository anybody can read and a
 * registry it may write to. The registry has to answer over HTTPS with a certificate the panel and the
 * builder both trust, which is why it is given and not started here. Two names are left there, `e2e` and
 * `e2e-again`: use a repository made for trials.
 *
 *   OPSIFIER_E2E=1 OPSIFIER_E2E_URL=http://127.0.0.1:3415 OPSIFIER_E2E_DOCKER_HOST=tcp://127.0.0.1:23815 \
 *   OPSIFIER_E2E_EMAIL=... OPSIFIER_E2E_PASSWORD=... \
 *   OPSIFIER_E2E_REGISTRY=registry.example.com OPSIFIER_E2E_REGISTRY_USER=... OPSIFIER_E2E_REGISTRY_PASSWORD=... \
 *   OPSIFIER_E2E_REPOSITORY=trials/hello OPSIFIER_E2E_SOURCE=https://github.com/docker-library/hello-world.git \
 *   OPSIFIER_E2E_BRANCH=master OPSIFIER_E2E_DOCKERFILE=amd64/Dockerfile OPSIFIER_E2E_CONTEXT=/amd64 \
 *   bunx vitest run apps/server/src/features/images/images.e2e.test.ts
 */
const enabled = process.env.OPSIFIER_E2E === "1" && process.env.OPSIFIER_E2E_REGISTRY !== undefined;
const BASE = `${process.env.OPSIFIER_E2E_URL ?? "http://127.0.0.1:3211"}/api/v1`;
const DOCKER_HOST = process.env.OPSIFIER_E2E_DOCKER_HOST ?? "unix:///var/run/docker.sock";
const REGISTRY = process.env.OPSIFIER_E2E_REGISTRY ?? "";
const REPOSITORY = process.env.OPSIFIER_E2E_REPOSITORY ?? "trials/hello";
const BRANCH = process.env.OPSIFIER_E2E_BRANCH ?? "main";
const USERNAME = process.env.OPSIFIER_E2E_REGISTRY_USER ?? "";
const PASSWORD = process.env.OPSIFIER_E2E_REGISTRY_PASSWORD ?? "";

const SLOW = 15 * 60_000;
const POLL_MS = 1000;
const LIMITS = { cpus: 1, memoryMb: 2048, atOnce: 1, cacheGb: 5 };

const { api, signIn } = e2ePanel(BASE);

/** Whoever pulls from a private registry signs in to it: this is their folder, apart from the one of whoever runs the test. */
const DOCKER_CONFIG = mkdtempSync(join(tmpdir(), "opsifier-e2e-docker-"));

const docker = (...args: string[]) =>
  execFileSync("docker", ["-H", DOCKER_HOST, ...args], {
    encoding: "utf8",
    env: { ...process.env, DOCKER_CONFIG },
  }).trim();

const project = `e2e-images-${Date.now().toString(36)}`;
const IMAGE = `/projects/${project}/images/hello`;
let registry = "";

async function finished(id: string): Promise<{ status: string; error: string | null; log?: string }> {
  for (;;) {
    const action = await api<{ status: string; error: string | null; log?: string }>(`/actions/${id}`);
    if (action.status !== "queued" && action.status !== "running") {
      return action;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

async function build(): Promise<{ build: ImageBuild; log: string }> {
  const { number } = await api<ImageBuild>(`${IMAGE}/builds`, "POST", {
    ref: { kind: "branch", name: BRANCH },
  });
  for (;;) {
    const now = await api<ImageBuild>(`${IMAGE}/builds/${number}`);
    if (now.status !== "waiting" && now.status !== "running") {
      const log = now.actionId === null ? "" : ((await finished(now.actionId)).log ?? "");
      return { build: now, log };
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

describe.skipIf(!enabled)("building an image, on real Docker", () => {
  beforeAll(async () => {
    if (USERNAME !== "") {
      const auth = Buffer.from(`${USERNAME}:${PASSWORD}`).toString("base64");
      const config = JSON.stringify({ auths: { [REGISTRY]: { auth } } });
      writeFileSync(join(DOCKER_CONFIG, "config.json"), config, { mode: 0o600 });
    }
    await signIn();
    await api("/projects", "POST", { name: project });
    const added = await api<{ id: string }>("/image-destinations", "POST", {
      name: project,
      address: REGISTRY,
      username: USERNAME,
      password: PASSWORD,
    });
    registry = added.id;
    const action = await api<{ id: string }>("/image-builders/main", "PUT", { ...LIMITS, isDefault: true });
    expect(await finished(action.id)).toMatchObject({ status: "succeeded", error: null });
    await api(`/projects/${project}/images`, "POST", {
      name: "hello",
      source: { type: "git", url: process.env.OPSIFIER_E2E_SOURCE ?? "" },
      dockerfile: process.env.OPSIFIER_E2E_DOCKERFILE ?? "Dockerfile",
      context: process.env.OPSIFIER_E2E_CONTEXT ?? "/",
      targets: [{ destination: registry, repository: REPOSITORY }],
      rules: [{ on: "branch", pattern: BRANCH, tags: ["e2e"] }],
      watch: false,
    });
  }, SLOW);

  afterAll(async () => {
    rmSync(DOCKER_CONFIG, { recursive: true, force: true });
    await api(IMAGE, "DELETE", { confirm: "hello" });
    const action = await api<{ id: string }>("/image-builders/main", "DELETE", {});
    await finished(action.id);
    await api(`/image-destinations/${registry}`, "DELETE", {});
    const removed = await api<{ id: string }>(`/projects/${project}`, "DELETE", { confirm: project });
    await finished(removed.id);
    // Neither the builder nor its cache is left, and the server's own images were never in play.
    expect(docker("ps", "--all", "--format", "{{.Names}}")).not.toContain(BUILDER_CONTAINER);
    expect(docker("volume", "ls", "--format", "{{.Name}}")).not.toContain(BUILDER);
  }, SLOW);

  it("starts a builder that is apart, limited, and measured", async () => {
    const [state] = JSON.parse(docker("inspect", BUILDER_CONTAINER)) as Array<{
      Config: { Image: string };
      HostConfig: { Memory: number; CpuPeriod: number; CpuQuota: number; CpuShares: number };
    }>;
    expect(state?.Config.Image).toBe(BUILDKIT_IMAGE);
    expect(state?.HostConfig.Memory).toBe(LIMITS.memoryMb * 1024 ** 2);
    expect((state?.HostConfig.CpuQuota ?? 0) / (state?.HostConfig.CpuPeriod ?? 1)).toBe(LIMITS.cpus);
    expect(state?.HostConfig.CpuShares).toBeLessThan(1024);
    const { items } = await api<ImageBuilderList>("/image-builders");
    expect(items[0]).toMatchObject({ status: "ready", problem: null });
    for (const { way, ownMs, kernelMs, bundledMs } of items[0]?.platforms ?? []) {
      expect(way === "own" ? ownMs : (kernelMs ?? bundledMs)).toBeGreaterThan(0);
    }
  });

  it("builds a branch and gives the image its name, which another name follows without a build", {
    timeout: SLOW,
  }, async () => {
    const { build: first, log } = await build();
    expect(first, log).toMatchObject({ status: "succeeded", problem: null });
    expect(first.digest).toMatch(/^sha256:/);
    expect(first.sizeBytes).toBeGreaterThan(0);
    expect(log).not.toContain(PASSWORD === "" ? "never" : PASSWORD);

    const given = await api<{ id: string }>(`${IMAGE}/tags`, "POST", {
      name: "e2e-again",
      build: first.number,
      replace: true,
    });
    expect(await finished(given.id)).toMatchObject({ status: "succeeded", error: null });
    const { items } = await api<ImageTagList>(`${IMAGE}/tags`);
    expect(items.map(({ name, digest }) => [name, digest]).sort()).toEqual([
      ["e2e", first.digest],
      ["e2e-again", first.digest],
    ]);
    // The registry says so too, to whoever pulls it.
    docker("pull", `${REGISTRY}/${REPOSITORY}@${first.digest}`);

    // The same commit again is the same image.
    const { build: second } = await build();
    expect(second).toMatchObject({ status: "succeeded", digest: first.digest, reusedBuild: first.number });
  });
});
