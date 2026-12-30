import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ActionEntry, ActionPage } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakeTools } from "../../core/tools";
import {
  apiErrorOf,
  call,
  createTestContext,
  setupAdmin,
  TEST_ORIGIN,
  type TestContext,
} from "../../testing/harness";
import { findService } from "../services/repo";
import { INSPECTOR_PATH, previewDockerfile, refreshPreviewDockerfiles, SNAPSHOT_PATH } from "./preview";
import { saveApp } from "./repo";

let context: TestContext;
let cookie: string;

const api = (path: string, method = "GET", body?: unknown) =>
  call(context.app, path, { method, body, cookie, origin: TEST_ORIGIN });

beforeEach(async () => {
  context = await createTestContext();
  cookie = await setupAdmin(context.app);
  await api("/api/v1/projects", "POST", { name: "studio-site" });
});

afterEach(async () => {
  await context.close();
});

/** A service with this Dockerfile, linked to the Studio when asked. */
async function preview(name: string, dockerfile: string, linked: boolean): Promise<void> {
  const path = `/api/v1/projects/studio-site/services/${name}`;
  await api("/api/v1/projects/studio-site/services", "POST", { name });
  expect((await api(`${path}/source`, "PUT", { type: "dockerfile", dockerfile })).status).toBe(200);
  const id = findService(context.deps.db, "studio-site", name)?.id;
  if (linked && id !== undefined && id !== null) {
    saveApp(context.deps.db, id, "/projects/site", new Date());
  }
}

const dockerfileOf = (name: string) => {
  const source = findService(context.deps.db, "studio-site", name)?.spec.source;
  return source?.type === "dockerfile" ? source.dockerfile : null;
};

describe("the panel's start", () => {
  it.each(["0.11.0", "0.49.0"])(
    "brings what %s wrote for a linked preview to the current template",
    async (version) => {
      const current = previewDockerfile({ uid: 10001, gid: 10001 });
      const fixture = join(import.meta.dirname, "fixtures", `preview-${version}.Dockerfile`);
      const earlier = readFileSync(fixture, "utf8");
      const changed = earlier.replace("WORKDIR /app", "RUN apt-get install -y make\nWORKDIR /app");
      await preview("preview", earlier, true);
      await preview("unlinked", earlier, false);
      await preview("custom", "FROM node:22\nUSER 10001:10001\n", true);
      await preview("changed", changed, true);

      expect(refreshPreviewDockerfiles(context.deps)).toBe(1);

      expect(dockerfileOf("preview")).toBe(current);
      // Not the Studio's, or not one the panel wrote: someone else's to change.
      expect(dockerfileOf("unlinked")).toBe(earlier);
      expect(dockerfileOf("custom")).toBe("FROM node:22\nUSER 10001:10001\n");
      // Changed by hand: someone needed what they added.
      expect(dockerfileOf("changed")).toBe(changed);
      // Nothing left to do the next time.
      expect(refreshPreviewDockerfiles(context.deps)).toBe(0);
    },
  );
});

describe("opening a project whose preview is stopped", () => {
  const PREVIEW = "/api/v1/projects/studio-site/services/preview";
  const current = previewDockerfile({ uid: 10001, gid: 10001 });
  const earlier = readFileSync(join(import.meta.dirname, "fixtures", "preview-0.49.0.Dockerfile"), "utf8");

  /** The latest Action, once none is queued or running. */
  async function latest(): Promise<ActionEntry | undefined> {
    for (let attempt = 0; attempt < 2000; attempt += 1) {
      const page = await call<ActionPage>(context.app, "/api/v1/actions?limit=100", { cookie });
      if (page.body.items.every(({ status }) => status !== "queued" && status !== "running")) {
        return page.body.items[0];
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("The Actions did not finish");
  }

  async function ask(what: "deploy" | "stop"): Promise<ActionEntry | undefined> {
    expect((await api(`${PREVIEW}/${what}`, "POST")).status).toBe(202);
    return latest();
  }

  /** A linked preview, deployed from this Dockerfile, then stopped. */
  async function stoppedPreview(dockerfile: string): Promise<void> {
    await preview("preview", dockerfile, true);
    expect((await ask("deploy"))?.status).toBe("succeeded");
    expect((await ask("stop"))?.status).toBe("succeeded");
  }

  const open = () => api(`${PREVIEW}/studio/preview/start`, "POST");
  const isStopped = () => findService(context.deps.db, "studio-site", "preview")?.spec.stopped;
  const failBuilds = (failing: boolean) => {
    (context.deps.tools as FakeTools).handler = failing
      ? ({ command }) => (command === "docker" ? { exitCode: 1, tail: ["boom"] } : undefined)
      : undefined;
  };

  it("builds it again when the panel has changed its template since, then starts it as it is", async () => {
    await stoppedPreview(earlier);
    expect(refreshPreviewDockerfiles(context.deps)).toBe(1);

    expect((await open()).body).toMatchObject({ started: true });

    expect(await latest()).toMatchObject({ type: "service.deploy", status: "succeeded" });
    expect(isStopped()).toBe(false);

    await ask("stop");
    expect((await open()).body).toMatchObject({ started: true });
    expect(await latest()).toMatchObject({ type: "service.start", status: "succeeded" });
  });

  it("deploys nothing that someone changed by hand and has not deployed", async () => {
    await stoppedPreview(current);
    const dockerfile = current.replace("WORKDIR /app", "RUN apt-get install -y make\nWORKDIR /app");
    expect((await api(`${PREVIEW}/source`, "PUT", { type: "dockerfile", dockerfile })).status).toBe(200);

    expect((await open()).body).toMatchObject({ started: true });

    expect(await latest()).toMatchObject({ type: "service.start", status: "succeeded" });
  });

  it("asks for no other build by itself once one has failed, until something is saved again", async () => {
    await stoppedPreview(earlier);
    context.advance(1000);
    refreshPreviewDockerfiles(context.deps);
    failBuilds(true);
    expect((await open()).body).toMatchObject({ started: true });
    expect(await latest()).toMatchObject({ type: "service.deploy", status: "failed" });

    const again = await open();

    expect(again.status).toBe(409);
    expect(apiErrorOf(again).code).toBe("studio_deploy_failed");
    expect(isStopped()).toBe(true);

    failBuilds(false);
    context.advance(1000);
    expect((await api(`${PREVIEW}/source`, "PUT", { type: "dockerfile", dockerfile: current })).status).toBe(
      200,
    );
    expect((await open()).body).toMatchObject({ started: true });
    expect(await latest()).toMatchObject({ type: "service.deploy", status: "succeeded" });
  });

  it("builds it again after a deployment that failed before the template changed", async () => {
    await stoppedPreview(earlier);
    failBuilds(true);
    expect((await ask("deploy"))?.status).toBe("failed");
    failBuilds(false);
    context.advance(1000);
    refreshPreviewDockerfiles(context.deps);

    expect((await open()).body).toMatchObject({ started: true });

    expect(await latest()).toMatchObject({ type: "service.deploy", status: "succeeded" });
  });
});

describe("the inspector", () => {
  it("may be loaded by a preview's page at its own address, unlike the panel's other files", async () => {
    const inspector = await call(context.app, INSPECTOR_PATH);
    const snapshot = await call(context.app, SNAPSHOT_PATH);
    const page = await call(context.app, "/");

    expect(inspector.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(snapshot.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(page.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  });
});

describe("the config of a preview's development server", () => {
  interface Plugin {
    name: string;
    enforce?: string;
    resolveId?: (id: string) => unknown;
    load?: (id: string) => unknown;
  }
  let folder: string;

  /** The config as the image holds it, with a project's folder of this machine in place of the container's. */
  async function pluginsOf(projects: readonly Plugin[]): Promise<Plugin[]> {
    const app = join(folder, "app");
    const text = /<<'EOF'\n(.*?)\nEOF\n/s.exec(previewDockerfile({ uid: 10001, gid: 10001 }))?.[1] ?? "";
    const vite = join(app, "node_modules/vite/dist/node/index.js");
    mkdirSync(dirname(vite), { recursive: true });
    // Of Vite, only how it reads the project's config and joins another one to it.
    writeFileSync(
      vite,
      `export const loadConfigFromFile = async () => ({ config: globalThis.projectConfig });
       export const mergeConfig = (one, other) => ({
         ...one, ...other, plugins: [...(one.plugins ?? []), ...(other.plugins ?? [])],
       });`,
    );
    writeFileSync(join(folder, "package.json"), '{ "type": "module" }');
    writeFileSync(
      join(folder, "vite.config.mjs"),
      text.replaceAll('"/app', JSON.stringify(app).slice(0, -1)),
    );
    Object.assign(globalThis, { projectConfig: { plugins: projects } });
    const config = await import(pathToFileURL(join(folder, "vite.config.mjs")).href);
    return (await config.default({ command: "serve", mode: "development" })).plugins;
  }

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "opsifier-preview-"));
  });
  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  it("refuses, before the project's own plugins, a name that Vite would run", async () => {
    const [guard, own] = await pluginsOf([{ name: "the-projects", enforce: "pre" }]);
    expect(own?.name).toBe("the-projects");
    expect(guard).toMatchObject({ name: "opsifier-studio-guard", enforce: "pre" });

    const asks = (id: string) => [() => guard?.resolveId?.(id), () => guard?.load?.(id)];
    for (const left of ["__vite-browser-external", "__vite-optional-peer-dep"]) {
      for (const id of [
        `${left}:\`);import '/@fs/etc/hostname';(\``,
        `${left}:fs\nimport "/@fs/etc/hostname"`,
        `${left}:fs' + run() + '`,
        `/\0${left}:\${process.env.HOME}`,
      ]) {
        for (const ask of asks(id)) {
          expect(ask, id).toThrow("not the name of a module");
        }
      }
      for (const id of [
        left,
        `${left}:fs`,
        `${left}:node:fs/promises`,
        `${left}:@scope/name.js:parent-package`,
        "/src/main.ts?t=1767052800000",
        "/src/pages/[id]/`odd name`.vue",
      ]) {
        for (const ask of asks(id)) {
          // Nothing said: Vite goes on as if it were not there.
          expect(ask(), id).toBeUndefined();
        }
      }
    }
  });
});
