import { createHash, randomBytes } from "node:crypto";
import { type ClientRequest, type IncomingHttpHeaders, request as overHttp } from "node:http";
import { request } from "node:https";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import type {
  ActionEntry,
  ConsoleInfo,
  CreatedApiKey,
  DomainEntry,
  DomainList,
  LogSearchResult,
  RegistryAccessWithPassword,
  RegistryCleanup,
  RegistryCleanupList,
  RegistryCleanupPreview,
  RegistryCleanupRequest,
  RegistryCopies,
  RegistryCopy,
  RegistryImageDetail,
  RegistryImagePage,
  RegistryOverview,
  RegistryTag,
  RegistryTagFamilies,
  RemovedRegistryAccess,
  SavedRegistryAccess,
  ServiceDetail,
} from "@opsifier/contract";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { e2ePanel } from "../../testing/e2e-panel";

/**
 * Sends images to a real registry behind the real proxy, as Docker does. What the stand-in answers was
 * written from what the real one answered once: this is what says whether it still does. Run it against a
 * panel in a Docker-in-Docker sandbox:
 *
 *   OPSIFIER_E2E=1 OPSIFIER_E2E_URL=http://127.0.0.1:3403 OPSIFIER_E2E_PROXY_PORT=28503 \
 *   OPSIFIER_E2E_EMAIL=... OPSIFIER_E2E_PASSWORD=... \
 *   bunx vitest run apps/server/src/features/registry/registry.e2e.test.ts
 *
 * The copies are made beside their original, unless another server of the panel is named. That one reads
 * the original as anybody does, so the name has to lead from there to the panel's proxy, and to answer with a
 * certificate that a registry trusts:
 *
 *   OPSIFIER_E2E_NODE=edge OPSIFIER_E2E_REGISTRY_HOST=registry.example.com
 *
 * With Docker of the panel's server, `OPSIFIER_E2E_DOCKER_HOST=tcp://127.0.0.1:2375`, the files of a registry
 * are looked at after a deletion, an image without a tag is made old enough to leave, the panel is cut off at
 * each step of a switch, and the file a copy keeps beside its images is spoilt. `--reporter=verbose` shows where
 * each cut fell.
 * `OPSIFIER_E2E_LONG=1` waits more than an hour, for a registry to go through its images by itself.
 */
const enabled = process.env.OPSIFIER_E2E === "1";
const PORT = Number(process.env.OPSIFIER_E2E_PROXY_PORT ?? 443);
const PROJECT = `e2e-registry-${Date.now().toString(36)}`;
const HOST = `${PROJECT}.example.test`;
const SERVICE = `/projects/${PROJECT}/services/images`;
const REGISTRY = `${SERVICE}/registry`;
/** Docker of the server the panel is on, for the few cases that look at the files of a registry. */
const DOCKER = process.env.OPSIFIER_E2E_DOCKER_HOST ?? "";
const DATA_DIR = process.env.OPSIFIER_E2E_DATA_DIR || "/var/lib/opsifier";
const SLOW = 300_000;
/** Longer than the minute Zot gives a request when it isn't told otherwise. */
const SLOW_LINE_MS = 70_000;
/** Past the minute the panel remembers what the images take. */
const COUNTED_AGAIN_MS = 61_000;

const MANIFEST = "application/vnd.docker.distribution.manifest.v2+json";
const CONFIG = "application/vnd.docker.container.image.v1+json";
const LAYER = "application/vnd.docker.image.rootfs.diff.tar.gzip";
/** One name for the same image made for several processors. */
const LIST = "application/vnd.docker.distribution.manifest.list.v2+json";
/** The same as the standard has them, which Docker writes when it says how it built an image. */
const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const INDEX = "application/vnd.oci.image.index.v1+json";
const OCI_CONFIG = "application/vnd.oci.image.config.v1+json";
const OCI_LAYER = "application/vnd.oci.image.layer.v1.tar+gzip";

const BASE = `${process.env.OPSIFIER_E2E_URL ?? "http://127.0.0.1:3403"}/api/v1`;
const { api, signIn } = e2ePanel(BASE);

interface Identity {
  name: string;
  password: string;
}

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

interface Asked {
  /** The address it is asked on, when it isn't that of the first registry here. */
  host?: string;
  body?: Buffer;
  type?: string;
  /** Sends the body a piece a second for this long. */
  sentOverMs?: number;
  /** Stops reading for this long once the answer has begun. */
  stalledMs?: number;
}

async function send(sent: ClientRequest, body: Buffer | undefined, overMs: number): Promise<void> {
  const whole = body ?? Buffer.alloc(0);
  const size = Math.max(1, Math.ceil(whole.length / Math.max(1, overMs / 1000)));
  for (let at = 0; at < whole.length && !sent.destroyed; at += size) {
    sent.write(whole.subarray(at, at + size));
    if (overMs > 0) {
      await sleep(1000);
    }
  }
  sent.end();
}

/** What the registry answers through the proxy, whose certificate is its own here. The path goes as it is. */
function ask(
  as: Identity | null,
  method: string,
  path: string,
  { host = HOST, body, type, sentOverMs = 0, stalledMs = 0 }: Asked = {},
): Promise<Reply> {
  const headers = {
    host,
    accept: [MANIFEST, LIST, OCI_MANIFEST, INDEX].join(", "),
    ...(as === null
      ? {}
      : { authorization: `Basic ${Buffer.from(`${as.name}:${as.password}`).toString("base64")}` }),
    ...(type === undefined ? {} : { "content-type": type }),
    ...(body === undefined ? {} : { "content-length": body.length }),
  };
  return new Promise((resolve, reject) => {
    const sent = request(
      { host: "127.0.0.1", port: PORT, path, method, headers, servername: host, rejectUnauthorized: false },
      (reply) => {
        const pieces: Buffer[] = [];
        reply.on("data", (piece: Buffer) => pieces.push(piece));
        reply.on("error", reject);
        if (stalledMs > 0) {
          reply.once("data", () => {
            reply.pause();
            void sleep(stalledMs).then(() => reply.resume());
          });
        }
        reply.on("end", () =>
          resolve({ status: reply.statusCode ?? 0, headers: reply.headers, body: Buffer.concat(pieces) }),
        );
      },
    );
    sent.on("error", reject);
    sent.setTimeout(60_000 + stalledMs, () => sent.destroy(new Error("timed out")));
    void send(sent, body, sentOverMs);
  });
}

const digestOf = (bytes: Buffer): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

interface Image {
  /** That of its manifest, when it is not Docker's own. */
  type?: string;
  manifest: Buffer;
  digest: string;
  blobs: Array<{ type: string; bytes: Buffer }>;
}

/** An image no other has a layer of, unless it is given some, with its manifest written as Docker writes it. */
const newImage = (...given: Buffer[]): Image => imageFor("amd64", given);

function imageFor(architecture: string, given: Buffer[] = []): Image {
  const layers = given.length === 0 ? [randomBytes(64_000)] : given;
  const packed = layers.map((layer) => gzipSync(layer));
  const created = "2026-05-01T08:00:00Z";
  const config = Buffer.from(
    JSON.stringify({
      architecture,
      os: "linux",
      created,
      config: { Labels: { mark: randomBytes(8).toString("hex") } },
      rootfs: { type: "layers", diff_ids: layers.map(digestOf) },
      history: layers.map(() => ({ created, created_by: "a test" })),
    }),
  );
  const part = (mediaType: string, bytes: Buffer) => ({
    mediaType,
    size: bytes.length,
    digest: digestOf(bytes),
  });
  // With its own spacing, which a registry that wrote the manifest again would not keep.
  const manifest = Buffer.from(
    JSON.stringify(
      {
        schemaVersion: 2,
        mediaType: MANIFEST,
        config: part(CONFIG, config),
        layers: packed.map((bytes) => part(LAYER, bytes)),
      },
      null,
      3,
    ),
  );
  return {
    manifest,
    digest: digestOf(manifest),
    blobs: [{ type: CONFIG, bytes: config }, ...packed.map((bytes) => ({ type: LAYER, bytes }))],
  };
}

interface ListedImage {
  what: Image;
  platform: { architecture: string; os: string };
  annotations?: Record<string, string>;
}

/** What a recent Docker makes of a single image: a list of it, and of a second that says how it was built. */
function attestedImage(): ListedImage[] {
  const made = (platform: ListedImage["platform"], layerType: string, layer: Buffer): Image => {
    const config = Buffer.from(
      JSON.stringify({ ...platform, config: {}, rootfs: { type: "layers", diff_ids: [digestOf(layer)] } }),
    );
    const bytes = layerType === OCI_LAYER ? gzipSync(layer) : layer;
    const manifest = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: OCI_MANIFEST,
        config: { mediaType: OCI_CONFIG, digest: digestOf(config), size: config.length },
        layers: [{ mediaType: layerType, digest: digestOf(bytes), size: bytes.length }],
      }),
    );
    const blobs = [
      { type: OCI_CONFIG, bytes: config },
      { type: LAYER, bytes },
    ];
    return { type: OCI_MANIFEST, manifest, digest: digestOf(manifest), blobs };
  };
  const own = { architecture: "amd64", os: "linux" };
  const unknown = { architecture: "unknown", os: "unknown" };
  const image = made(own, OCI_LAYER, randomBytes(64_000));
  const statement = Buffer.from(
    JSON.stringify({ _type: "https://in-toto.io/Statement/v0.1", mark: randomBytes(8).toString("hex") }),
  );
  return [
    { what: image, platform: own },
    {
      what: made(unknown, "application/vnd.in-toto+json", statement),
      platform: unknown,
      annotations: {
        "vnd.docker.reference.digest": image.digest,
        "vnd.docker.reference.type": "attestation-manifest",
      },
    },
  ];
}

/** The same image for one processor, as a part of a list. */
const madeFor = (architecture: string): ListedImage => ({
  what: imageFor(architecture),
  platform: { architecture, os: "linux" },
});

interface PushOptions {
  layerOverMs?: number;
  host?: string;
}

/** Sends what an image is made of. Nothing leads to it before its manifest is there as well. */
async function pushFiles(
  as: Identity,
  name: string,
  image: Image,
  { layerOverMs = 0, host = HOST }: PushOptions = {},
): Promise<void> {
  for (const { bytes, type } of image.blobs) {
    const started = await ask(as, "POST", `/v2/${name}/blobs/uploads/`, { host });
    expect(started.status, started.body.toString()).toBe(202);
    const { pathname, search } = new URL(started.headers.location ?? "", `https://${host}`);
    const digest = `${search === "" ? "?" : `${search}&`}digest=${digestOf(bytes)}`;
    const sent = await ask(as, "PUT", `${pathname}${digest}`, {
      host,
      body: bytes,
      type: "application/octet-stream",
      sentOverMs: type === LAYER ? layerOverMs : 0,
    });
    expect(sent.status, sent.body.toString()).toBe(201);
  }
}

async function pushManifest(
  as: Identity,
  name: string,
  tag: string,
  image: Image,
  { host = HOST }: PushOptions = {},
): Promise<Reply> {
  const answer = await ask(as, "PUT", `/v2/${name}/manifests/${tag}`, {
    host,
    body: image.manifest,
    type: image.type ?? MANIFEST,
  });
  expect(answer.status, answer.body.toString()).toBe(201);
  return answer;
}

/** What `docker push` does. */
async function push(
  as: Identity,
  name: string,
  tag: string,
  image: Image,
  options: PushOptions = {},
): Promise<Reply> {
  await pushFiles(as, name, image, options);
  return pushManifest(as, name, tag, image, options);
}

/** Sends an image of its own under each of so many tags, ten at a time, and answers with the tags. */
async function pushMany(
  as: Identity,
  name: string,
  prefix: string,
  count: number,
  host = HOST,
): Promise<string[]> {
  const tags = Array.from({ length: count }, (_, index) => `${prefix}-${index + 1}`);
  for (let at = 0; at < count; at += 10) {
    await Promise.all(tags.slice(at, at + 10).map((tag) => push(as, name, tag, newImage(), { host })));
  }
  return tags;
}

/**
 * Sends several images as one, as Docker does: each by its digest, then the list of them under a tag. A
 * registry takes the list without those that are `lacking`.
 */
async function pushList(
  as: Identity,
  name: string,
  tag: string,
  type: string,
  images: ListedImage[],
  { host = HOST, lacking = [] }: { host?: string; lacking?: ListedImage[] } = {},
): Promise<{ digest: string; manifests: string[]; files: string[] }> {
  for (const { what } of images.filter((image) => !lacking.includes(image))) {
    await push(as, name, what.digest, what, { host });
  }
  const manifests = images.map(({ what, platform, annotations }) => ({
    mediaType: what.type ?? MANIFEST,
    digest: what.digest,
    size: what.manifest.length,
    platform,
    ...(annotations === undefined ? {} : { annotations }),
  }));
  const body = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: type, manifests }));
  const sent = await ask(as, "PUT", `/v2/${name}/manifests/${tag}`, { host, body, type });
  expect(sent.status, sent.body.toString()).toBe(201);
  return {
    digest: digestOf(body),
    manifests: [digestOf(body), ...images.map(({ what }) => what.digest)],
    files: images.flatMap(({ what }) => what.blobs.map(({ bytes }) => digestOf(bytes))),
  };
}

const manifestOf = (as: Identity | null, name: string, reference: string): Promise<Reply> =>
  ask(as, "GET", `/v2/${name}/manifests/${reference}`);

async function finished(id: string): Promise<void> {
  for (;;) {
    const { status, error } = await api<ActionEntry>(`/actions/${id}`);
    if (status === "succeeded") {
      return;
    }
    if (status !== "queued" && status !== "running") {
      throw new Error(`The action ended as ${status}: ${error}`);
    }
    await sleep(500);
  }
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

/** Gives an access. Once the panel says that the registry goes by it, it has to work the first time. */
async function given(
  name: string,
  level: "pull" | "push",
  images: string[],
  registry = REGISTRY,
): Promise<Identity> {
  const made = await api<RegistryAccessWithPassword>(`${registry}/accesses`, "POST", { name, level, images });
  expect(made.settings).toBe("applied");
  return { name, password: made.password };
}

const idOf = async (name: string): Promise<string> => {
  const { accesses } = await api<{ accesses: Array<{ id: string; name: string }> }>(`${REGISTRY}/accesses`);
  return accesses.find((access) => access.name === name)?.id ?? "";
};

/** Which containers run it, by the names Docker gave them. */
const tasks = async (): Promise<string[]> =>
  (await api<ConsoleInfo>(`${SERVICE}/console`)).tasks.map(({ name }) => name);

/** Asks Docker without its command, which need not be where these tests run. */
const docker = <T>(method: string, path: string, body?: unknown): Promise<T> =>
  new Promise((resolve, reject) => {
    const { protocol, hostname, port, pathname } = new URL(DOCKER);
    const sent = overHttp(
      {
        ...(protocol === "unix:" ? { socketPath: pathname } : { host: hostname, port }),
        method,
        path,
        headers: { host: "docker", "content-type": "application/json" },
      },
      (reply) => {
        const pieces: Buffer[] = [];
        reply.on("data", (piece: Buffer) => pieces.push(piece));
        reply.on("end", () => {
          const text = Buffer.concat(pieces).toString();
          if ((reply.statusCode ?? 500) >= 300) {
            reject(new Error(`${method} ${path}: ${reply.statusCode} ${text}`));
          } else {
            resolve((text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : undefined) as T);
          }
        });
      },
    );
    sent.on("error", reject);
    sent.end(body === undefined ? undefined : JSON.stringify(body));
  });

const panelContainer = async (): Promise<string> => {
  const filters = { label: ["com.docker.swarm.service.name=opsifier"], status: ["running"] };
  const query = encodeURIComponent(JSON.stringify(filters));
  const [found] = await docker<Array<{ Id: string }>>("GET", `/containers/json?filters=${query}`);
  if (found === undefined) {
    throw new Error("The panel's container is not on this Docker");
  }
  return found.Id;
};

/** Runs a program in the panel's container, where the folders of its server's services are. */
const inPanel = async (...command: string[]): Promise<number> => {
  const container = await panelContainer();
  const { Id } = await docker<{ Id: string }>("POST", `/containers/${container}/exec`, { Cmd: command });
  await docker("POST", `/exec/${Id}/start`, { Detach: true });
  const { ExitCode } = await until(
    () => docker<{ Running: boolean; ExitCode: number }>("GET", `/exec/${Id}/json`),
    ({ Running }) => !Running,
  );
  return ExitCode;
};

describe.skipIf(!enabled)("a real registry", () => {
  let build: Identity;

  beforeAll(async () => {
    await signIn();
    await api("/projects", "POST", { name: PROJECT });
    const made = await api<ServiceDetail>(`/projects/${PROJECT}/registries`, "POST", { name: "images" });
    await finished(made.activeAction?.id ?? "");
    await api<DomainEntry>(`${SERVICE}/domains`, "POST", { host: HOST, port: 5000, https: true });
    await until(
      () => ask(null, "GET", "/v2/"),
      ({ status }) => status === 401,
    );
    build = await given("build", "push", ["*"]);
  }, SLOW);

  afterAll(async () => {
    const gone = await api<ActionEntry>(SERVICE, "DELETE", { confirm: "images" }).catch(() => undefined);
    if (gone !== undefined) {
      await finished(gone.id);
    }
    await api(`/projects/${PROJECT}`, "DELETE", { confirm: PROJECT }).catch(() => undefined);
  }, SLOW);

  it(
    "keeps an image as Docker sent it, byte for byte",
    async () => {
      const image = newImage();
      const sent = await push(build, "team/site", "1.0.0", image);
      expect(sent.headers["docker-content-digest"]).toBe(image.digest);

      const got = await manifestOf(build, "team/site", "1.0.0");
      expect(got.status).toBe(200);
      expect(got.headers["docker-content-digest"]).toBe(image.digest);
      expect(got.headers["content-type"]).toBe(MANIFEST);
      expect(got.body.equals(image.manifest)).toBe(true);
    },
    SLOW,
  );

  it(
    "takes and gives a layer over a line that needs more than a minute for it",
    async () => {
      // More than the way there can hold, so that the registry still has some to give when reading goes on.
      const large = newImage(randomBytes(96 * 1024 * 1024));
      await push(build, "slow/down", "1", large);
      const layer = large.blobs.find(({ type }) => type === LAYER)?.bytes ?? Buffer.alloc(0);
      const small = newImage(randomBytes(4 * 1024 * 1024));

      const [sent, got] = await Promise.all([
        push(build, "slow/up", "1", small, { layerOverMs: SLOW_LINE_MS }),
        ask(build, "GET", `/v2/slow/down/blobs/${digestOf(layer)}`, { stalledMs: SLOW_LINE_MS }),
      ]);
      expect(sent.headers["docker-content-digest"]).toBe(small.digest);
      expect([got.status, got.body.equals(layer)]).toEqual([200, true]);
    },
    SLOW,
  );

  it(
    "gives a builder that reads through it what its access opens, and nothing else",
    async () => {
      const image = newImage();
      await push(build, "library/base", "3", image);
      await push(build, "private/base", "3", newImage());
      const mirror = await given("mirror", "pull", ["library/*"]);

      // What names the registry it stands in for goes along with each question.
      const got = await ask(mirror, "GET", "/v2/library/base/manifests/3?ns=docker.io");
      expect([got.status, digestOf(got.body)]).toEqual([200, image.digest]);
      const { bytes } = image.blobs[1] ?? { bytes: Buffer.alloc(0) };
      const layer = await ask(mirror, "GET", `/v2/library/base/blobs/${digestOf(bytes)}?ns=docker.io`);
      expect([layer.status, layer.body.equals(bytes)]).toEqual([200, true]);
      expect((await ask(mirror, "GET", "/v2/library/base/tags/list")).status).toBe(200);

      expect((await manifestOf(mirror, "private/base", "3")).status).toBe(403);
      expect((await ask(mirror, "POST", "/v2/library/base/blobs/uploads/")).status).toBe(403);
      expect((await ask(mirror, "DELETE", "/v2/library/base/manifests/3")).status).toBe(403);
      expect((await manifestOf(null, "library/base", "3")).status).toBe(401);
      const catalog = JSON.parse((await ask(mirror, "GET", "/v2/_catalog")).body.toString()) as {
        repositories: string[];
      };
      expect(catalog.repositories).toEqual(["library/base"]);
    },
    SLOW,
  );

  it(
    "opens to each what it was given, however the names overlap",
    async () => {
      const names = ["ta/aa", "ta/ab", "ta/aa/deep", "tab", "tabby/one", "tb/one"];
      for (const name of names) {
        await push(build, name, "1", newImage());
      }
      const who = {
        whole: { access: await given("whole", "pull", ["ta/aa"]), opens: ["ta/aa"] },
        folder: { access: await given("folder", "pull", ["ta/*"]), opens: ["ta/aa", "ta/ab", "ta/aa/deep"] },
        start: {
          access: await given("start", "pull", ["ta*"]),
          opens: ["ta/aa", "ta/ab", "ta/aa/deep", "tab", "tabby/one"],
        },
        longer: { access: await given("longer", "pull", ["tab*"]), opens: ["tab", "tabby/one"] },
        two: { access: await given("two", "pull", ["tab", "tb/one"]), opens: ["tab", "tb/one"] },
      };
      for (const [name, { access, opens }] of Object.entries(who)) {
        const seen = await Promise.all(names.map((image) => manifestOf(access, image, "1")));
        const got = names.filter((_, index) => seen[index]?.status === 200);
        expect([name, ...got]).toEqual([name, ...opens]);
        expect(new Set(seen.map(({ status }) => status))).toEqual(new Set([200, 403]));
      }
    },
    SLOW,
  );

  it(
    "goes by a change as soon as the panel says so, without starting again",
    async () => {
      await push(build, "change/site", "1", newImage());
      const running = await tasks();
      const server = await given("server", "pull", ["change/*"]);
      expect((await manifestOf(server, "change/site", "1")).status).toBe(200);
      const access = `${REGISTRY}/accesses/${await idOf("server")}`;

      const raised = await api<SavedRegistryAccess>(access, "PUT", { level: "push", images: ["change/*"] });
      expect(raised.settings).toBe("applied");
      expect((await ask(server, "POST", "/v2/change/site/blobs/uploads/")).status).toBe(202);

      const renewed = await api<RegistryAccessWithPassword>(`${access}/password`, "POST");
      expect(renewed.settings).toBe("applied");
      expect((await manifestOf(server, "change/site", "1")).status).toBe(401);
      const again = { name: "server", password: renewed.password };
      expect((await manifestOf(again, "change/site", "1")).status).toBe(200);

      const removed = await api<RemovedRegistryAccess>(access, "DELETE", { confirm: "server" });
      expect(removed.settings).toBe("applied");
      expect((await manifestOf(again, "change/site", "1")).status).toBe(401);
      expect(running).toHaveLength(1);
      expect(await tasks()).toEqual(running);
    },
    SLOW,
  );

  it(
    "tells a visitor nothing of itself, whichever way the path is written",
    async () => {
      const paths = [
        "/",
        "/home",
        "/livez",
        "/metrics",
        "/v2/_zot/ext/mgmt",
        "/v2/_zot/ext/search?query={GlobalSearch(query:%22a%22){Page{TotalCount}}}",
        "/v2//_zot/ext/mgmt",
        "/v2/team/../_zot/ext/mgmt",
        "/v2/team/%2e%2e/_zot/ext/mgmt",
        "/v2/%5fzot/ext/mgmt",
        "/v2/team%2f..%2f_zot/ext/mgmt",
      ];
      for (const path of paths) {
        for (const as of [null, build]) {
          const { status, body } = await ask(as, "GET", path);
          expect([path, status >= 200 && status < 300]).toEqual([path, false]);
          expect(body.toString()).not.toMatch(/distSpecVersion|releaseTag|TotalCount/);
        }
      }
    },
    SLOW,
  );

  it(
    "shows the panel what is there, and counts once what two images share",
    async () => {
      const shared = randomBytes(6_000_000);
      const image = newImage(shared);
      // What the other tests left counts too, and may have come since it was last added up.
      await sleep(COUNTED_AGAIN_MS);
      const { usedBytes: before } = await api<RegistryOverview>(REGISTRY);
      const added = ({ usedBytes }: RegistryOverview): number => (usedBytes ?? 0) - (before ?? 0);
      await push(build, "shared/one", "1", image);
      await push(build, "shared/one", "latest", image);
      await push(build, "shared/two", "1", newImage(shared));

      const page = await until(
        () => api<RegistryImagePage>(`${REGISTRY}/images?search=shared%2F&sort=name`),
        ({ found }) => found === 2,
      );
      expect(page.images.map(({ name, tags }) => [name, tags])).toEqual([
        ["shared/one", 2],
        ["shared/two", 1],
      ]);
      expect(page.images[0]?.bytes).toBeGreaterThan(shared.length);
      expect(page.images[0]?.pushedAt).not.toBeNull();

      const { tags } = await api<RegistryImageDetail>(`${REGISTRY}/image?name=shared%2Fone`);
      expect(tags.map(({ tag, digest, platforms }) => [tag, digest, platforms])).toEqual(
        expect.arrayContaining([
          ["1", image.digest, ["linux/amd64"]],
          ["latest", image.digest, ["linux/amd64"]],
        ]),
      );
      expect(tags[0]?.builtAt).toBe("2026-05-01T08:00:00.000Z");

      const overview = await until(
        () => api<RegistryOverview>(REGISTRY),
        (read) => added(read) > shared.length,
      );
      expect(overview).toMatchObject({ state: "answering", settings: "applied", disk: "server" });
      expect(before).not.toBeNull();
      expect(added(overview)).toBeLessThan(2 * shared.length);
      expect(overview.freeBytes).toBeGreaterThan(0);
    },
    SLOW,
  );

  it(
    "keeps what a tag named before, and the other tags of an image that loses one",
    async () => {
      const [before, after] = [newImage(), newImage()];
      await push(build, "replaced/site", "stable", before);
      await push(build, "replaced/site", "stable", after);
      await push(build, "replaced/site", "2.0.0", after);

      expect((await manifestOf(build, "replaced/site", before.digest)).status).toBe(200);
      await api(`${REGISTRY}/tags`, "DELETE", { image: "replaced/site", tag: "stable", confirm: "stable" });
      expect((await manifestOf(build, "replaced/site", "stable")).status).toBe(404);
      const left = await manifestOf(build, "replaced/site", "2.0.0");
      expect([left.status, left.headers["docker-content-digest"]]).toEqual([200, after.digest]);
    },
    SLOW,
  );

  it(
    "has its images and its accesses after it was started again",
    async () => {
      const image = newImage();
      await push(build, "kept/site", "1", image);
      await finished((await api<ActionEntry>(`${SERVICE}/restart`, "POST")).id);

      const got = await until(
        () => manifestOf(build, "kept/site", "1"),
        ({ status }) => status === 200,
      );
      expect(digestOf(got.body)).toBe(image.digest);
    },
    SLOW,
  );

  describe("its clean-up", () => {
    const CLEANUP = `${REGISTRY}/cleanup`;
    const SITE = `/projects/${PROJECT}/services/site`;
    /** More than two pages of what the panel asks for at a time. */
    const MANY = 230;
    const shared = randomBytes(6_000_000);
    const LAST_REVIEW: RegistryCleanupRequest = {
      rules: [{ images: "cleaned/*", tags: "review-*", keep: { type: "latest", count: 1 } }],
    };

    const look = async (settings: RegistryCleanupRequest): Promise<RegistryCleanupList> => {
      const list = await until(
        () => api<RegistryCleanupPreview>(`${CLEANUP}/preview`, "POST", settings),
        ({ status }) => status === "ready",
      );
      if (list.status !== "ready") {
        throw new Error("It was waited for");
      }
      return list;
    };
    const tagsOf = async (image: string): Promise<Record<string, RegistryTag>> => {
      const name = encodeURIComponent(image);
      const { tags } = await api<RegistryImageDetail>(`${REGISTRY}/image?name=${name}`);
      return Object.fromEntries(tags.map((tag) => [tag.tag, tag]));
    };
    const downloadsOf = async (image: string) =>
      Object.fromEntries(Object.values(await tagsOf(image)).map(({ tag, downloads }) => [tag, downloads]));

    // All of it before the first look: the panel goes by what it read for the two minutes after one.
    beforeAll(async () => {
      for (const tag of ["review-1", "review-2", "review-3", "1.0.0"]) {
        await push(build, "cleaned/site", tag, newImage(shared, randomBytes(1_000_000)));
      }
      const many = newImage();
      await push(build, "paged/site", "v-1", many);
      for (let first = 2; first <= MANY; first += 10) {
        const numbers = Array.from({ length: Math.min(10, MANY + 1 - first) }, (_, index) => first + index);
        const answers = await Promise.all(
          numbers.map((number) =>
            ask(build, "PUT", `/v2/paged/site/manifests/v-${number}`, {
              body: many.manifest,
              type: MANIFEST,
            }),
          ),
        );
        expect(new Set(answers.map(({ status }) => status))).toEqual(new Set([201]));
      }
    }, SLOW);

    afterAll(async () => {
      const gone = await api<ActionEntry>(SITE, "DELETE", { confirm: "site" }).catch(() => undefined);
      if (gone !== undefined) {
        await finished(gone.id);
      }
    }, SLOW);

    it(
      "dates a version by when it got its tag, and a tag sent again by what it names since",
      async () => {
        const image = newImage();
        await push(build, "dated/site", "first", image);
        await push(build, "dated/site", "moved", image);
        await sleep(3_000);
        await push(build, "dated/site", "promoted", image);
        await push(build, "dated/site", "moved", newImage());

        const { first, promoted, moved } = await tagsOf("dated/site");
        expect([promoted?.digest, moved?.digest === first?.digest]).toEqual([first?.digest, false]);
        const after = (tag: RegistryTag | undefined): number =>
          Date.parse(tag?.pushedAt ?? "") - Date.parse(first?.pushedAt ?? "");
        expect(after(promoted)).toBeGreaterThan(2_000);
        expect(after(moved)).toBeGreaterThan(2_000);
      },
      SLOW,
    );

    it(
      "says what rules would take away, layer by layer, and looking is no download",
      async () => {
        expect((await manifestOf(build, "cleaned/site", "review-1")).status).toBe(200);
        const before = await downloadsOf("cleaned/site");
        expect(before).toEqual({ "1.0.0": 0, "review-1": 1, "review-2": 0, "review-3": 0 });

        const list = await look(LAST_REVIEW);
        expect(list.leaving.map(({ image, tag }) => [image, tag])).toEqual([
          ["cleaned/site", "review-1"],
          ["cleaned/site", "review-2"],
        ]);
        expect(list.leavingBytes).toBeGreaterThan(2 * shared.length);
        // A layer each, with its settings and its manifest: the other two still need the one they share.
        expect(list.freedBytes).toBeGreaterThan(2_000_000);
        expect(list.freedBytes).toBeLessThan(2_100_000);
        expect(list).toMatchObject({ partial: false, silent: { count: 0 } });

        const [downloaded, never] = [
          { tag: "review-1", keptFor: "downloaded", downloadedAt: expect.any(String) },
          { downloadedAt: null },
        ];
        const production = await look({
          rules: [{ images: "cleaned/*", tags: "*", keep: { type: "latest", count: 1 } }],
          production: ["*"],
        });
        expect(production.kept).toMatchObject([downloaded]);
        expect(production.leaving).toMatchObject([
          { tag: "review-2", ...never },
          { tag: "review-3", ...never },
        ]);

        expect(await downloadsOf("cleaned/site")).toEqual(before);
      },
      SLOW,
    );

    it(
      "goes through every version of an image that has hundreds",
      async () => {
        const read = await until(
          () => api<RegistryTagFamilies>(`${CLEANUP}/tags`),
          ({ status }) => status === "ready",
        );
        expect(read).toMatchObject({
          families: expect.arrayContaining([
            expect.objectContaining({ pattern: "v-*", versions: MANY, images: 1 }),
          ]),
        });
        const list = await look({
          rules: [{ images: "paged/site", tags: "v-*", keep: { type: "latest", count: 1 } }],
        });
        expect(list.rules).toEqual([{ versions: MANY, leaving: MANY - 1 }]);
        // Each is another name for the same, which the one that stays still needs.
        expect([list.leavingTotal, list.freedBytes]).toEqual([MANY - 1, 0]);
      },
      SLOW,
    );

    it(
      "deletes what somebody agreed to, and nothing that a service uses or that came since",
      async () => {
        await api(`/projects/${PROJECT}/services`, "POST", { name: "site", type: "app" });
        await api(`${REGISTRY}/projects`, "PUT", { project: PROJECT, images: ["cleaned/*"] });
        const image = `${HOST}/cleaned/site:review-1`;
        await api(`${SITE}/source`, "PUT", { type: "image", image });
        expect(await api<RegistryCleanup>(CLEANUP, "PUT", LAST_REVIEW)).toMatchObject({ state: "waiting" });
        const list = await look(LAST_REVIEW);
        expect(list.leaving.map(({ tag }) => tag)).toEqual(["review-2"]);
        expect(list.kept).toMatchObject([{ tag: "review-1", keptFor: "used" }]);

        const key = await api<CreatedApiKey>("/me/api-keys", "POST", { name: PROJECT, level: "write" });
        const refused = await fetch(`${BASE}${CLEANUP}/acceptance`, {
          method: "POST",
          headers: { authorization: `Bearer ${key.token}`, "content-type": "application/json" },
          body: JSON.stringify({ list: list.id }),
        });
        await api(`/me/api-keys/${key.id}`, "DELETE");
        expect(refused.status, await refused.text()).toBe(403);

        await push(build, "cleaned/site", "review-4", newImage());
        const agreed = await api<ActionEntry>(`${CLEANUP}/acceptance`, "POST", { list: list.id });
        await finished(agreed.id);
        const left = await Promise.all(
          ["1.0.0", "review-1", "review-2", "review-3", "review-4"].map(async (tag) => [
            tag,
            (await manifestOf(build, "cleaned/site", tag)).status,
          ]),
        );
        expect(left).toEqual([
          ["1.0.0", 200],
          ["review-1", 200],
          ["review-2", 404],
          ["review-3", 200],
          ["review-4", 200],
        ]);

        const after = await api<RegistryCleanup>(CLEANUP);
        expect(after).toMatchObject({ state: "on", last: { outcome: "cleaned", versions: 1 } });
        expect(after.last?.freedBytes).toBeGreaterThan(1_000_000);
        expect(await api<RegistryCleanup>(`${CLEANUP}/acceptance`, "DELETE")).toMatchObject({
          state: "waiting",
        });
      },
      SLOW,
    );

    it(
      "keeps a tag that is sent again while it deletes many others",
      async () => {
        const image = "renewed/site";
        const tags = await pushMany(build, image, "old", 180);
        // All but their manifests is there before, so that each is sent in a moment. The last ones stay anyway.
        const again = tags.slice(0, 170).flatMap((tag, index) => (index % 10 === 5 ? [tag] : []));
        const sent = again.map((tag) => ({ tag, what: newImage() }));
        for (const { what } of sent) {
          await pushFiles(build, image, what);
        }
        const settings: RegistryCleanupRequest = {
          rules: [{ images: image, tags: "old-*", keep: { type: "latest", count: 1 } }],
        };
        await api(CLEANUP, "PUT", settings);
        const { id } = await until(
          () => look(settings),
          ({ leavingTotal }) => leavingTotal === tags.length - 1,
        );
        const agreed = await api<ActionEntry>(`${CLEANUP}/acceptance`, "POST", { list: id });
        for (const { tag, what } of sent) {
          await pushManifest(build, image, tag, what);
        }
        await finished(agreed.id);

        const left = await tagsOf(image);
        expect(Object.keys(left)).toHaveLength(sent.length + 1);
        for (const { tag, what } of sent) {
          const { status, headers } = await manifestOf(build, image, tag);
          expect([tag, status, headers["docker-content-digest"]]).toEqual([tag, 200, what.digest]);
          for (const { bytes } of what.blobs) {
            const file = await ask(build, "GET", `/v2/${image}/blobs/${digestOf(bytes)}`);
            expect([tag, file.status]).toEqual([tag, 200]);
          }
        }
        // Fewer went than were to go: some were sent again before it was their turn, or this shows nothing.
        const { last } = await api<RegistryCleanup>(CLEANUP);
        expect(last?.outcome).toBe("cleaned");
        expect(last?.versions).toBeLessThan(tags.length - 1);
        await api(`${CLEANUP}/acceptance`, "DELETE");
      },
      SLOW,
    );

    const FILES = `${DATA_DIR}/projects/${PROJECT}/images/volumes/data`;
    /** What it answers for each of these, which needs no tag to be there. */
    const statusesOf = (image: string, ...digests: string[]): Promise<number[]> =>
      Promise.all(digests.map(async (digest) => (await manifestOf(build, image, digest)).status));
    const forget = (image: string, tag: string) =>
      api(`${REGISTRY}/tags`, "DELETE", { image, tag, confirm: tag });

    it(
      "leaves nothing of a version that somebody deletes, but what another is made of",
      async () => {
        const image = "whole/site";
        const [shared, alone] = [madeFor("amd64"), madeFor("arm64")];
        const gone = await pushList(build, image, "1", LIST, [shared, alone]);
        const left = await pushList(build, image, "2", LIST, [shared]);
        await forget(image, "1");
        expect(await statusesOf(image, gone.digest, alone.what.digest)).toEqual([404, 404]);
        expect(await statusesOf(image, left.digest, shared.what.digest)).toEqual([200, 200]);
        if (DOCKER !== "") {
          const has = (digest: string) => inPanel("grep", "-q", digest, `${FILES}/${image}/index.json`);
          const found = [gone.digest, alone.what.digest, left.digest, shared.what.digest].map(has);
          expect(await Promise.all(found)).toEqual([1, 1, 0, 0]);
        }
      },
      SLOW,
    );

    it(
      "keeps what another tag still names, until that one goes as well",
      async () => {
        const [image, what] = ["twice/site", newImage()];
        await push(build, image, "1", what);
        await push(build, image, "latest", what);
        await forget(image, "1");
        const { status, headers } = await manifestOf(build, image, "latest");
        expect([status, headers["docker-content-digest"]]).toEqual([200, what.digest]);
        for (const { bytes } of what.blobs) {
          expect((await ask(build, "GET", `/v2/${image}/blobs/${digestOf(bytes)}`)).status).toBe(200);
        }
        await forget(image, "latest");
        expect(await statusesOf(image, what.digest)).toEqual([404]);
      },
      SLOW,
    );

    it.skipIf(DOCKER === "")(
      "lets go of what a tag named before it was sent again, once somebody chose for how long it stays",
      async () => {
        const image = "moving/site";
        const [old, late, now] = [newImage(), newImage(), newImage()];
        for (const what of [old, late, now]) {
          await push(build, image, "dev", what);
        }
        expect(await statusesOf(image, old.digest, late.digest)).toEqual([200, 200]);
        // What was sent in the last day stays whatever is chosen. This one is two days older by now.
        const day = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10).replaceAll("-", "");
        const file = `${FILES}/${image}/blobs/${old.digest.replace(":", "/")}`;
        expect(await inPanel("touch", "-t", `${day}0000`, file)).toBe(0);

        const settings: RegistryCleanupRequest = { rules: [], untaggedDays: 0 };
        await api(CLEANUP, "PUT", settings);
        // It goes by what it read for two minutes, when a case before this one ended halfway.
        const { id, untagged } = await until(
          () => look(settings),
          ({ untagged: { leaving } }) => leaving.some(({ digest }) => digest === old.digest),
        );
        expect(untagged.leaving.map((one) => [one.image, one.digest])).toEqual([[image, old.digest]]);
        expect(untagged.staying).toBeGreaterThanOrEqual(1);
        await finished((await api<ActionEntry>(`${CLEANUP}/acceptance`, "POST", { list: id })).id);
        expect(await statusesOf(image, old.digest, late.digest, now.digest)).toEqual([404, 200, 200]);
        const { headers } = await manifestOf(build, image, "dev");
        expect(headers["docker-content-digest"]).toBe(now.digest);
        const last = { outcome: "cleaned", versions: 0, untagged: 1 };
        expect(await api<RegistryCleanup>(CLEANUP)).toMatchObject({ state: "on", last });
        await api(`${CLEANUP}/acceptance`, "DELETE");
      },
      SLOW,
    );
  });
});

describe.skipIf(!enabled)("the copies of a real registry", () => {
  const NODE = process.env.OPSIFIER_E2E_NODE;
  const project = `e2e-copies-${Date.now().toString(36)}`;
  const host = process.env.OPSIFIER_E2E_REGISTRY_HOST ?? `${project}.example.test`;
  const at = (name: string): string => `/projects/${project}/services/${name}`;
  const THIRD = "images-3";
  const LEDGER = `${DATA_DIR}/projects/${project}/${THIRD}/volumes/data/.opsifier-copy.json`;
  /** Each time one takes the place of the other, these change places too. */
  let [original, copy] = ["images", "images-2"];
  let build: Identity;
  let server: Identity;
  /** Every name of the original, with the one the panel gave it. */
  let hosts: string[] = [];
  /** The lists of images that were sent, with the digest of everything there is of each. */
  const lists: Array<{ image: string; digest: string; manifests: string[]; files: string[] }> = [];

  const look = (name = original) => api<RegistryCopies>(`${at(name)}/registry/copies`);
  const theCopy = async (name = copy): Promise<RegistryCopy> => {
    const found = (await look(name)).copies.find(({ service }) => service === name);
    if (found === undefined) {
      throw new Error(`${name} is not a copy`);
    }
    return found;
  };
  /** Has it compared now, rather than within five minutes, and waits until it has everything. */
  const complete = async (name = copy): Promise<RegistryCopy> => {
    await api(`${at(name)}/registry/copy/check`, "POST");
    return until(
      () => theCopy(name),
      ({ state }) => state === "current",
    );
  };
  const tagsOf = async (service: string, image: string): Promise<Record<string, RegistryTag>> => {
    const path = `${at(service)}/registry/image?name=${encodeURIComponent(image)}`;
    const { tags } = await api<RegistryImageDetail>(path);
    return Object.fromEntries(tags.map((tag) => [tag.tag, tag]));
  };
  const namesIn = async (service: string): Promise<string[]> =>
    (await api<RegistryImagePage>(`${at(service)}/registry/images?sort=name`)).images.map(({ name }) => name);
  const hostsOf = async (service: string): Promise<string[]> =>
    (await api<DomainList>(`${at(service)}/domains`)).domains.map((domain) => domain.host).sort();
  const run = async (path: string, method = "POST", body?: unknown): Promise<void> =>
    finished((await api<ActionEntry>(path, method, body)).id);

  /** A registry answers before its first deployment is over, and can't be started again until then. */
  const deployed = async (name: string): Promise<void> => {
    const { activeAction } = await api<ServiceDetail>(at(name));
    if (activeAction !== null) {
      await finished(activeAction.id);
    }
  };

  const pull = (image: string, tag: string, as = server): Promise<Reply> =>
    ask(as, "GET", `/v2/${image}/manifests/${tag}`, { host });
  const send = async (image: string, tag: string, what = newImage()): Promise<string> => {
    await push(build, image, tag, what, { host });
    return what.digest;
  };
  const sendList = async (image: string, tag: string, type: string, images: ListedImage[]) => {
    lists.push({ image, ...(await pushList(build, image, tag, type, images, { host })) });
  };
  const forget = (image: string, tag: string, service = original) =>
    api(`${at(service)}/registry/tags`, "DELETE", { image, tag, confirm: tag });
  const digestIn = async (service: string, image: string, tag: string): Promise<string | undefined> =>
    (await tagsOf(service, image))[tag]?.digest;

  /** Pulls one image again and again, as servers do. What it returns stops it, and says what was refused. */
  const pulling = (image: string, tag: string) => {
    const refused: string[] = [];
    let asked = 0;
    let isOver = false;
    const all = (async () => {
      while (!isOver) {
        const status = await pull(image, tag).then(
          (reply) => reply.status,
          (error: unknown) => String(error),
        );
        asked += 1;
        if (status !== 200) {
          refused.push(`${new Date().toISOString()} ${status}`);
        }
        await sleep(100);
      }
    })();
    return async () => {
      isOver = true;
      await all;
      return { asked, refused };
    };
  };

  const changePlaces = (): void => {
    [original, copy] = [copy, original];
  };
  const switchOver = (withoutOriginal = false): Promise<void> =>
    run(`${at(copy)}/registry/copy/switch`, "POST", { confirm: copy, withoutOriginal });

  beforeAll(async () => {
    await signIn();
    await api("/projects", "POST", { name: project });
    const made = await api<ServiceDetail>(`/projects/${project}/registries`, "POST", { name: original });
    await finished(made.activeAction?.id ?? "");
    // The name the panel gave it stays its main one: a server that can't read it there has to find this one.
    await api(`${at(original)}/domains`, "POST", { host, port: 5000, https: true });
    await until(
      () => ask(null, "GET", "/v2/", { host }),
      ({ status }) => status === 401,
    );
    build = await given("build", "push", ["*"], `${at(original)}/registry`);
    server = await given("server", "pull", ["team/*"], `${at(original)}/registry`);
    hosts = await hostsOf(original);
  }, SLOW);

  /** So that a case that fails halfway leaves the next one what it needs. */
  beforeEach(async () => {
    const { original: one, copies } = await look("images");
    [original, copy] = one.service === "images" ? ["images", "images-2"] : ["images-2", "images"];
    for (const { service } of [one, ...copies]) {
      if ((await api<ServiceDetail>(at(service))).stopped) {
        await run(`${at(service)}/start`);
      }
    }
  }, SLOW);

  afterAll(async () => {
    for (const name of [THIRD, copy, original]) {
      await run(at(name), "DELETE", { confirm: name }).catch(() => undefined);
    }
    await api(`/projects/${project}`, "DELETE", { confirm: project }).catch(() => undefined);
  }, SLOW);

  it(
    "get everything their original has, byte for byte, those for two processors included",
    async () => {
      await send("team/site", "1");
      await send("team/site", "2");
      await send("team/api", "1");
      await sendList("team/both", "1", LIST, [madeFor("amd64"), madeFor("arm64")]);
      await sendList("team/attested", "1", INDEX, attestedImage());

      const created = await api<RegistryCopies>(`${at(original)}/registry/copies`, "POST", {
        name: copy,
        ...(NODE === undefined ? {} : { node: NODE }),
      });
      expect(created.copies).toMatchObject([{ service: copy, node: NODE ?? null }]);
      await deployed(copy);
      expect(await complete()).toMatchObject({ versions: 5, missing: { versions: 0 }, problem: null });

      expect(await namesIn(copy)).toEqual(await namesIn(original));
      for (const image of ["team/site", "team/api", "team/both", "team/attested"]) {
        const [there, here] = [await tagsOf(original, image), await tagsOf(copy, image)];
        const digests = (tags: typeof there) => Object.values(tags).map(({ tag, digest }) => [tag, digest]);
        expect(digests(here).sort()).toEqual(digests(there).sort());
      }
      const shown = await Promise.all(
        lists.map(async ({ image, digest }) => {
          const { "1": one } = await tagsOf(copy, image);
          const platforms = (one?.platforms ?? []).filter((platform) => platform !== "unknown/unknown");
          return [image, one?.digest === digest, [...platforms].sort()];
        }),
      );
      expect(shown).toEqual([
        ["team/both", true, ["linux/amd64", "linux/arm64"]],
        ["team/attested", true, ["linux/amd64"]],
      ]);
    },
    SLOW,
  );

  it(
    "count as no download once they have an image",
    async () => {
      const counted = async () =>
        Object.fromEntries(
          await Promise.all(
            ["team/site", "team/api", "team/both", "team/attested"].map(async (image) => [
              image,
              Object.values(await tagsOf(original, image)).map(({ tag, downloads }) => [tag, downloads]),
            ]),
          ),
        );
      const before = await counted();
      for (let times = 0; times < 3; times += 1) {
        await complete();
      }
      expect(await counted()).toEqual(before);
    },
    SLOW,
  );

  it(
    "get what is sent again under the same tag",
    async () => {
      const digest = await send("team/site", "2");
      await complete();
      await until(
        () => digestIn(copy, "team/site", "2"),
        (found) => found === digest,
      );
    },
    SLOW,
  );

  it(
    "keep what leaves their original, for a week",
    async () => {
      const digest = await digestIn(original, "team/site", "1");
      await forget("team/site", "1");
      await complete();
      expect(await digestIn(original, "team/site", "1")).toBeUndefined();
      expect(await digestIn(copy, "team/site", "1")).toBe(digest);
      expect(await theCopy()).toMatchObject({ leaving: 1, onlyHereTotal: 0 });
    },
    SLOW,
  );

  it(
    "take its place while everybody goes on pulling, with the same passwords",
    async () => {
      const digest = (await digestIn(original, "team/site", "2")) ?? "";
      const stop = pulling("team/site", "2");
      await switchOver();
      const { asked, refused } = await stop();
      changePlaces();
      expect([asked > 0, refused]).toEqual([true, []]);

      const got = await pull("team/site", "2");
      expect([got.status, digestOf(got.body)]).toEqual([200, digest]);
      expect((await pull("other/site", "1")).status).toBe(403);
      expect([await hostsOf(original), await hostsOf(copy)]).toEqual([hosts, []]);

      // The one that had the place is a copy now, and gets what is sent to the other.
      const sent = await send("team/site", "3");
      await complete();
      expect(await digestIn(copy, "team/site", "3")).toBe(sent);
      expect(await look(copy)).toMatchObject({ role: "copy", original: { service: original } });
    },
    SLOW,
  );

  it(
    "take the place of one that is lost, which is a copy once it is back",
    async () => {
      const former = await send("team/site", "dev");
      await complete();
      // Sent just before it is lost, when no copy may have them yet.
      const last = { late: await send("team/site", "late"), dev: await send("team/site", "dev") };
      await run(`${at(original)}/stop`);
      const refused = await switchOver().then(
        () => "",
        (error: unknown) => String(error),
      );
      expect(refused).toMatch(/409.*registry_original_silent/);

      await switchOver(true);
      changePlaces();
      expect((await pull("team/site", "3")).status).toBe(200);
      const after = await send("team/site", "4");
      expect(await hostsOf(original)).toEqual(hosts);
      // Nobody else has these any more: every image of a list, down to its last layer, is to be had here.
      expect(lists.map(({ image }) => image)).toEqual(["team/both", "team/attested"]);
      for (const { image, manifests, files } of lists) {
        const paths = [
          ...manifests.map((digest) => [`manifests/${digest}`, digest]),
          ...files.map((digest) => [`blobs/${digest}`, digest]),
        ];
        for (const [path, digest] of paths) {
          const got = await ask(server, "GET", `/v2/${image}/${path}`, { host });
          expect([image, path, got.status, digestOf(got.body)]).toEqual([image, path, 200, digest]);
        }
      }

      await run(`${at(copy)}/start`);
      const back = await complete();
      expect(await digestIn(copy, "team/site", "4")).toBe(after);
      const alone = (name: string) =>
        back.onlyHere.find(({ image, tag }) => image === "team/site" && tag === name);
      for (const [tag, digest] of Object.entries(last)) {
        expect([tag, await digestIn(copy, "team/site", tag)]).toEqual([tag, digest]);
        const there = await digestIn(original, "team/site", tag);
        expect([tag, there === digest || alone(tag) !== undefined]).toEqual([tag, true]);
      }
      // What the other has under that tag comes once somebody deletes this one, and not before.
      if (alone("dev") !== undefined) {
        expect(alone("dev")).toMatchObject({ differs: true });
        expect(await digestIn(original, "team/site", "dev")).toBe(former);
        await forget("team/site", "dev", copy);
        await until(
          () => digestIn(copy, "team/site", "dev"),
          (digest) => digest === former,
        );
      }
    },
    SLOW,
  );

  it(
    "have an image that was sent after the list that names it before they take the place, busy as they may be",
    async () => {
      const [image, first, second] = ["team/parts", madeFor("amd64"), madeFor("arm64")];
      const lacking = [second];
      const { digest } = await pushList(build, image, "1", LIST, [first, second], { host, lacking });
      expect((await pull(image, second.what.digest)).status).toBe(404);
      await complete();
      expect(await digestIn(copy, image, "1")).toBe(digest);

      await push(build, image, second.what.digest, second.what, { host });
      // More than it copies in a few seconds, so that it is at work when it is asked to look into everything.
      const many = await pushMany(build, "team/many", "v", 150, host);
      await switchOver();
      changePlaces();
      // Nobody else is asked for it any more: it is there, or it is lost.
      const got = await pull(image, second.what.digest);
      expect([got.status, digestOf(got.body)]).toEqual([200, second.what.digest]);
      for (const { bytes } of second.what.blobs) {
        expect((await ask(server, "GET", `/v2/${image}/blobs/${digestOf(bytes)}`, { host })).status).toBe(
          200,
        );
      }
      expect(Object.keys(await tagsOf(original, "team/many")).sort()).toEqual([...many].sort());
    },
    SLOW,
  );

  describe.skipIf(DOCKER === "")("with Docker of the panel's server", () => {
    /** As a power cut does, and Docker starts it again. Resolves once it answers. */
    const cut = async (container: string): Promise<void> => {
      await docker("POST", `/containers/${container}/kill`);
      await until(
        () =>
          look().then(
            () => true,
            () => false,
          ),
        (answers) => answers,
      );
    };

    it(
      "keep what they know in a file that a registry takes for nothing of its own",
      async () => {
        const made = await api<RegistryCopies>(`${at(original)}/registry/copies`, "POST", {
          name: THIRD,
          node: "main",
        });
        expect(made.copies.map(({ service }) => service)).toContain(THIRD);
        await deployed(THIRD);
        await complete(THIRD);
        const everything = await namesIn(original);
        const isAsBefore = async () => {
          expect(await inPanel("test", "-s", LEDGER)).toBe(0);
          expect(await namesIn(THIRD)).toEqual(everything);
          const about = await api<LogSearchResult>(`${at(THIRD)}/logs/search?q=.opsifier-copy.json`);
          expect(about.lines).toEqual([]);
        };
        await isAsBefore();
        await run(`${at(THIRD)}/restart`);
        await complete(THIRD);
        await isAsBefore();
      },
      SLOW,
    );

    it(
      "take nothing away without that file, nor with one that is cut short",
      async () => {
        const spoilt: Array<[string, string[]]> = [
          ["gone", ["rm", LEDGER]],
          ["cut-short", ["sh", "-c", 'printf "{\\"of\\":" > "$0"', LEDGER]],
        ];
        for (const [index, [tag, command]] of spoilt.entries()) {
          const digest = await send("team/kept", tag);
          await complete(THIRD);
          await forget("team/kept", tag);
          expect((await complete(THIRD)).leaving).toBeGreaterThanOrEqual(1);

          const container = await panelContainer();
          expect(await inPanel(...command)).toBe(0);
          await cut(container);
          await complete(THIRD);
          expect(await theCopy(THIRD)).toMatchObject({ leaving: 0, problem: null });
          expect((await theCopy(THIRD)).onlyHereTotal).toBeGreaterThan(index);
          expect(await digestIn(THIRD, "team/kept", tag)).toBe(digest);
          expect(await inPanel("test", "-s", LEDGER)).toBe(0);
        }
      },
      2 * SLOW,
    );

    it.skipIf(process.env.OPSIFIER_E2E_LONG !== "1")(
      "still have it once the registry has gone through its images",
      async () => {
        const before = await namesIn(THIRD);
        // A registry does that an hour after it started, then every hour.
        await sleep(65 * 60_000);
        await signIn();
        expect(await inPanel("test", "-s", LEDGER)).toBe(0);
        expect(await namesIn(THIRD)).toEqual(before);
        const about = await api<LogSearchResult>(`${at(THIRD)}/logs/search?q=.opsifier-copy.json`);
        expect(about.lines).toEqual([]);
      },
      70 * 60_000,
    );

    it(
      "leave one registry on the address, whichever step the panel is cut off at",
      async () => {
        for (const step of ["switch-copy", "switch-last", "switch-pass", "switch-check", "switch-close"]) {
          await complete();
          const stop = pulling("team/site", "4");
          const container = await panelContainer();
          const { id } = await api<ActionEntry>(`${at(copy)}/registry/copy/switch`, "POST", {
            confirm: copy,
          });
          let seen: ActionEntry;
          do {
            seen = await api<ActionEntry>(`/actions/${id}`);
          } while (seen.phase !== step && (seen.status === "queued" || seen.status === "running"));
          await cut(container);
          const since = Date.now();

          const after = await until(
            () => look(),
            ({ switching, original: one }) => switching === null && one.state === "answering",
          );
          if (after.original.service !== original) {
            changePlaces();
          }
          expect([original, copy].sort()).toEqual(["images", "images-2"]);
          expect(await look(copy)).toMatchObject({ role: "copy", original: { service: original } });
          // A server that comes back a moment after the panel shows what it had until it is told.
          await until(
            () =>
              Promise.all([hostsOf(original), hostsOf(copy)]).then(
                (found) => JSON.stringify(found),
                (error: unknown) => String(error),
              ),
            (found) => found === JSON.stringify([hosts, []]),
          );
          await until(
            () => ask(build, "POST", "/v2/team/site/blobs/uploads/", { host }),
            ({ status }) => status === 202,
          );
          const ended = await api<ActionEntry>(`/actions/${id}`);
          const seconds = Math.round((Date.now() - since) / 1000);
          console.info(
            `Cut off for ${step}, last seen ${seen.status} at ${seen.phase}, then ${ended.status}. ${original} has the place, and takes images after ${seconds} s`,
          );

          const sent = await send("team/site", step);
          await complete();
          expect(await digestIn(copy, "team/site", step)).toBe(sent);
          const { asked, refused } = await stop();
          expect([step, asked > 0, refused]).toEqual([step, true, []]);
        }
      },
      5 * SLOW,
    );
  });
});
