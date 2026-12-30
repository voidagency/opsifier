import { createHash, randomBytes } from "node:crypto";
import { request } from "node:https";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import type {
  DeploymentPage,
  DomainEntry,
  DomainList,
  ImagesToPull,
  RegistryAccessWithPassword,
  RegistryShares,
  SavedRegistryShares,
  ServiceDetail,
  ServiceSource,
  TagsToPull,
} from "@opsifier/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { e2ePanel, PanelRefusal } from "../../../testing/e2e-panel";
import { smallestProgram } from "../../processors/elf";
import type { Processor } from "../../processors/kinds";
import { tarArchive } from "../../service-tabs/source/build/archive-testing";
import type { Finished } from "./testing";

/**
 * Runs services from a real registry that wants a password, without giving them one. Run it against a panel in
 * a Docker-in-Docker sandbox:
 *
 *   OPSIFIER_E2E=1 OPSIFIER_E2E_URL=http://127.0.0.1:3403 OPSIFIER_E2E_PROXY_PORT=28503 \
 *   OPSIFIER_E2E_EMAIL=... OPSIFIER_E2E_PASSWORD=... \
 *   bunx vitest run apps/server/src/features/registry/projects/projects.e2e.test.ts
 *
 * Docker of the sandbox has to find the registry's address and to believe its certificate, which nobody
 * signed there. It does without asking for a name that leads to 127.0.0.1, as the one given here does, if the
 * sandbox can look names up. For a service on another server of the panel, name that server, and an address
 * its Docker finds the panel's proxy under and believes, as with `--insecure-registry`:
 *
 *   OPSIFIER_E2E_NODE=edge OPSIFIER_E2E_REGISTRY_HOST=registry.example.com
 */
const enabled = process.env.OPSIFIER_E2E === "1";
const PORT = Number(process.env.OPSIFIER_E2E_PROXY_PORT ?? 443);
const NODE = process.env.OPSIFIER_E2E_NODE ?? "";
const GIVEN_HOST = process.env.OPSIFIER_E2E_REGISTRY_HOST ?? "";
const RUN = Date.now().toString(36);
const TOOLS = `e2e-tools-${RUN}`;
const SHOP = `e2e-shop-${RUN}`;
const LAB = `e2e-lab-${RUN}`;
const HOST = GIVEN_HOST === "" ? `${TOOLS}.127-0-0-1.sslip.io` : GIVEN_HOST;
const IMAGE = `${HOST}/team/site`;
const REGISTRY = `/projects/${TOOLS}/services/images`;
const SLOW = 300_000;

const MANIFEST = "application/vnd.docker.distribution.manifest.v2+json";
const LIST = "application/vnd.docker.distribution.manifest.list.v2+json";
const CONFIG = "application/vnd.docker.container.image.v1+json";
const LAYER = "application/vnd.docker.image.rootfs.diff.tar.gzip";

const { api, signIn } = e2ePanel(`${process.env.OPSIFIER_E2E_URL ?? "http://127.0.0.1:3403"}/api/v1`);

/** Waits for a signal, again and again: `pause()`, and `ppoll()` of nothing where there is no such call. */
const WAITS: Readonly<Record<Processor, string>> = {
  amd64: "b822000000" + "0f05" + "ebf7",
  arm64: "280980d2" + "010000d4" + "feffff17",
};

/** A program that never ends, which is all a service needs to stay up. */
function waitingProgram(processor: Processor): Buffer {
  const program = smallestProgram(processor);
  const code = Buffer.from(WAITS[processor], "hex");
  // As long as what it is written over, so nothing the file says of itself changes.
  code.copy(program, program.length - code.length);
  return program;
}

/** The archive a layer is. The helper only takes text, so the program is written over as many letters. */
function layerOf(processor: Processor): Buffer {
  const program = waitingProgram(processor);
  const archive = tarArchive([{ name: "wait", content: "-".repeat(program.length), mode: 0o755 }]);
  program.copy(archive, 512);
  return archive;
}

const digestOf = (bytes: Buffer): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const part = (mediaType: string, bytes: Buffer) => ({
  mediaType,
  size: bytes.length,
  digest: digestOf(bytes),
});

let build: { name: string; password: string } | null = null;

/** Asks the registry through the proxy, whose certificate is its own here. */
function ask(
  method: string,
  path: string,
  { body, type }: { body?: Buffer; type?: string } = {},
): Promise<{ status: number; location: string; said: string }> {
  const headers = {
    host: HOST,
    ...(build === null
      ? {}
      : { authorization: `Basic ${Buffer.from(`${build.name}:${build.password}`).toString("base64")}` }),
    ...(type === undefined ? {} : { "content-type": type }),
    ...(body === undefined ? {} : { "content-length": body.length }),
  };
  return new Promise((resolve, reject) => {
    const sent = request(
      { host: "127.0.0.1", port: PORT, path, method, headers, servername: HOST, rejectUnauthorized: false },
      (reply) => {
        const pieces: Buffer[] = [];
        reply.on("data", (piece: Buffer) => pieces.push(piece));
        reply.on("error", reject);
        reply.on("end", () =>
          resolve({
            status: reply.statusCode ?? 0,
            location: reply.headers.location ?? "",
            said: Buffer.concat(pieces).toString(),
          }),
        );
      },
    );
    sent.on("error", reject);
    sent.setTimeout(60_000, () => sent.destroy(new Error("timed out")));
    sent.end(body);
  });
}

async function sendBlob(image: string, bytes: Buffer): Promise<void> {
  const started = await ask("POST", `/v2/${image}/blobs/uploads/`);
  expect(started.status, started.said).toBe(202);
  const { pathname, search } = new URL(started.location, `https://${HOST}`);
  const sent = await ask("PUT", `${pathname}${search === "" ? "?" : `${search}&`}digest=${digestOf(bytes)}`, {
    body: bytes,
    type: "application/octet-stream",
  });
  expect(sent.status, sent.said).toBe(201);
}

/** Under a tag, or by its digest alone without one. */
async function sendManifest(image: string, tag: string | null, type: string, content: object) {
  const body = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: type, ...content }));
  const sent = await ask("PUT", `/v2/${image}/manifests/${tag ?? digestOf(body)}`, { body, type });
  expect(sent.status, sent.said).toBe(201);
  return part(type, body);
}

/** Sends a version for each processor a server can have, one no other is like, and gives its digest. */
async function send(image: string, tag: string): Promise<string> {
  const manifests = [];
  for (const architecture of ["amd64", "arm64"] as const) {
    const layer = layerOf(architecture);
    const packed = gzipSync(layer);
    const config = Buffer.from(
      JSON.stringify({
        architecture,
        os: "linux",
        created: new Date().toISOString(),
        config: { Entrypoint: ["/wait"], Labels: { mark: randomBytes(8).toString("hex") } },
        rootfs: { type: "layers", diff_ids: [digestOf(layer)] },
      }),
    );
    await sendBlob(image, packed);
    await sendBlob(image, config);
    const content = { config: part(CONFIG, config), layers: [part(LAYER, packed)] };
    const sent = await sendManifest(image, null, MANIFEST, content);
    manifests.push({ ...sent, platform: { architecture, os: "linux" } });
  }
  return (await sendManifest(image, tag, LIST, { manifests })).digest;
}

async function until<T>(read: () => Promise<T>, wanted: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + SLOW / 2;
  for (;;) {
    const value = await read();
    if (wanted(value)) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`Waited too long, last read: ${JSON.stringify(value)}`);
    }
    await sleep(1_000);
  }
}

const isOver = ({ status }: Finished): boolean => status !== "queued" && status !== "running";
const ended = (id: string): Promise<Finished> => until(() => api<Finished>(`/actions/${id}`), isOver);

/** Has the panel do something, and gives how it ended. */
const run = async (path: string, method = "POST", body: unknown = {}): Promise<Finished> =>
  ended((await api<Finished>(path, method, body)).id);

async function works(path: string): Promise<Finished> {
  const action = await run(path);
  expect(action.status, `${path}\n${action.error}\n${action.log}`).toBe("succeeded");
  return action;
}

const at = (project: string, service: string): string => `/projects/${project}/services/${service}`;
const answering = () =>
  until(
    () => ask("GET", "/v2/"),
    ({ status }) => status === (build === null ? 401 : 200),
  );
const share = (project: string | null, ...images: string[]) =>
  api<SavedRegistryShares>(`${REGISTRY}/registry/projects`, "PUT", { project, images });
const setImage = (project: string, service: string, image: string) =>
  api<ServiceSource>(`${at(project, service)}/source`, "PUT", { type: "image", image });
/** What a project finds in this registry: the panel may have others that are open to it. */
async function imagesFor(project: string): Promise<ImagesToPull["images"]> {
  const { images } = await api<ImagesToPull>(`/projects/${project}/images-to-pull`);
  return images.filter(({ image }) => image.startsWith(`${HOST}/`));
}
const makeApp = (project: string, name: string, more = {}) =>
  api<ServiceDetail>(`/projects/${project}/services`, "POST", { name, ...more });

const statusOf = async (project: string, service: string) =>
  (await api<ServiceDetail>(at(project, service))).status;

/** The image the last deployment of a service put in place, by its digest. */
async function deployedAt(project: string, service: string): Promise<string | null> {
  const { items } = await api<DeploymentPage>(`${at(project, service)}/deployments`);
  return items[0]?.deployment?.digest ?? null;
}

/** What a refusal of the panel says, for one that has to come. */
async function refusal(asked: Promise<unknown>): Promise<{ status: number; body: string }> {
  try {
    await asked;
  } catch (error) {
    if (error instanceof PanelRefusal) {
      return { status: error.status, body: error.body };
    }
    throw error;
  }
  throw new Error("The panel did not refuse");
}

/** Has something done while the registry is stopped, and starts it again whatever came of it. */
async function whileStopped(what: () => Promise<void>): Promise<void> {
  await works(`${REGISTRY}/stop`);
  try {
    await what();
  } finally {
    await works(`${REGISTRY}/start`);
    await answering();
  }
}

describe.skipIf(!enabled)("services that take their images from a real registry of their panel", () => {
  let first = "";
  let second = "";

  beforeAll(async () => {
    await signIn();
    for (const name of [TOOLS, SHOP, LAB]) {
      await api("/projects", "POST", { name });
    }
    const made = await api<ServiceDetail>(`/projects/${TOOLS}/registries`, "POST", { name: "images" });
    await ended(made.activeAction?.id ?? "");
    for (const { id } of (await api<DomainList>(`${REGISTRY}/domains`)).domains) {
      await api(`${REGISTRY}/domains/${id}`, "DELETE");
    }
    await api<DomainEntry>(`${REGISTRY}/domains`, "POST", { host: HOST, port: 5000, https: true });
    await answering();
    const asked = { name: "build", level: "push", images: ["*"] };
    const access = await api<RegistryAccessWithPassword>(`${REGISTRY}/registry/accesses`, "POST", asked);
    build = { name: "build", password: access.password };
    await answering();
    first = await send("team/site", "v1");
    second = await send("team/site", "v2");
    await send("private/base", "v1");
  }, SLOW);

  afterAll(async () => {
    for (const project of [LAB, SHOP, TOOLS]) {
      const { services } = await api<{ services: Array<{ name: string }> }>(`/projects/${project}`);
      for (const { name } of services) {
        await run(at(project, name), "DELETE", { confirm: name });
      }
      await api(`/projects/${project}`, "DELETE", { confirm: project });
    }
  }, SLOW);

  it(
    "run a private image nobody gave a password for, chosen from a list",
    async () => {
      expect((await share(SHOP, "team/*")).settings).toBe("applied");
      expect(await imagesFor(SHOP)).toMatchObject([{ image: IMAGE, newestTag: "v2" }]);
      const { tags } = await api<TagsToPull>(
        `/projects/${SHOP}/images-to-pull/tags?image=${encodeURIComponent(IMAGE)}`,
      );
      expect(tags.map(({ tag, digest }) => [tag, digest])).toEqual([
        ["v2", second],
        ["v1", first],
      ]);
      expect(tags[0]?.platforms.toSorted()).toEqual(["linux/amd64", "linux/arm64"]);

      await makeApp(SHOP, "web");
      expect(await setImage(SHOP, "web", `${IMAGE}:v1`)).toMatchObject({ username: null });
      await works(`${at(SHOP, "web")}/deploy`);
      expect(await deployedAt(SHOP, "web")).toBe(`${IMAGE}@${first}`);
      expect(await statusOf(SHOP, "web")).toBe("running");
    },
    SLOW,
  );

  it(
    "are refused what is not open to their project, before it is saved",
    async () => {
      await makeApp(LAB, "web");
      const none = await refusal(setImage(LAB, "web", `${IMAGE}:v1`));
      expect(none.status, none.body).toBe(409);
      expect(none.body).toContain("image_not_shared");
      expect(await imagesFor(LAB)).toEqual([]);

      // The registry is open to this project, but not for this image.
      await makeApp(SHOP, "base");
      const other = await refusal(setImage(SHOP, "base", `${HOST}/private/base:v1`));
      expect(other.body).toContain("image_not_shared");
    },
    SLOW,
  );

  it(
    "run it in a stack too, whose Compose is told no password",
    async () => {
      await api(`/projects/${SHOP}/compose`, "POST", { name: "stack" });
      const content = `services:\n  web:\n    image: ${IMAGE}:v2\n    restart: always\n`;
      await api(`${at(SHOP, "stack")}/compose/source`, "PUT", { type: "inline", content });
      await works(`${at(SHOP, "stack")}/deploy`);
      expect(await statusOf(SHOP, "stack")).toBe("running");
    },
    SLOW,
  );

  it(
    "go on running when their project loses the registry, and are not deployed again",
    async () => {
      const { shares } = await api<RegistryShares>(`${REGISTRY}/registry/projects`);
      expect(shares).toMatchObject([{ project: SHOP, services: 2, relying: 2 }]);
      expect((await share(SHOP)).shares).toEqual([]);
      await works(`${at(SHOP, "web")}/restart`);

      for (const service of ["web", "stack"]) {
        const refused = await run(`${at(SHOP, service)}/deploy`);
        expect(refused.status, refused.log).toBe("failed");
        expect(refused.error).toContain(`not open to the project ${SHOP}`);
        expect(await statusOf(SHOP, service)).toBe("running");
      }

      await share(SHOP, "team/*");
      await works(`${at(SHOP, "web")}/deploy`);
    },
    SLOW,
  );

  it(
    "are deployed again while the registry is stopped, with an image the server has",
    async () => {
      await setImage(SHOP, "web", `${IMAGE}:v1@${first}`);
      await whileStopped(async () => {
        const again = await works(`${at(SHOP, "web")}/deploy`);
        expect(again.log).toContain("is on this server already");
        expect(await statusOf(SHOP, "web")).toBe("running");

        // Only the registry knows which version this tag is now.
        await setImage(SHOP, "web", `${IMAGE}:v2`);
        expect((await run(`${at(SHOP, "web")}/deploy`)).status).toBe("failed");
      });
      await works(`${at(SHOP, "web")}/deploy`);
      expect(await deployedAt(SHOP, "web")).toBe(`${IMAGE}@${second}`);
    },
    SLOW,
  );

  it.skipIf(NODE === "" || GIVEN_HOST === "")(
    "do all that on another server of the panel",
    async () => {
      await makeApp(LAB, "far", { node: NODE });
      const far = at(LAB, "far");
      expect((await refusal(setImage(LAB, "far", `${IMAGE}:v1`))).body).toContain("image_not_shared");

      // The panel tells its servers at once, and does not wait for them.
      await share(LAB, "team/site");
      const save = () => setImage(LAB, "far", `${IMAGE}:v1@${first}`).then(Boolean, () => false);
      await until(save, (isSaved) => isSaved);
      await works(`${far}/deploy`);
      expect(await deployedAt(LAB, "far")).toBe(`${IMAGE}@${first}`);
      expect(await statusOf(LAB, "far")).toBe("running");
      await whileStopped(async () => {
        expect((await works(`${far}/deploy`)).log).toContain("is on this server already");
      });

      await share(LAB);
      const refused = await until(
        () => run(`${far}/deploy`),
        ({ status }) => status === "failed",
      );
      expect(refused.error).toContain(`not open to the project ${LAB}`);
      expect(await statusOf(LAB, "far")).toBe("running");
    },
    SLOW,
  );
});
