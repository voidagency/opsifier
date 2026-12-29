import { createHash, randomBytes } from "node:crypto";
import type { ClientRequest, IncomingHttpHeaders } from "node:http";
import { request } from "node:https";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import type {
  ActionEntry,
  ConsoleInfo,
  DomainEntry,
  RegistryAccessWithPassword,
  RegistryImageDetail,
  RegistryImagePage,
  RegistryOverview,
  RemovedRegistryAccess,
  SavedRegistryAccess,
  ServiceDetail,
} from "@opsifier/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { e2ePanel } from "../../testing/e2e-panel";

/**
 * Sends images to a real registry behind the real proxy, as Docker does. What the stand-in answers was
 * written from what the real one answered once: this is what says whether it still does. Run it against a
 * panel in a Docker-in-Docker sandbox:
 *
 *   OPSIFIER_E2E=1 OPSIFIER_E2E_URL=http://127.0.0.1:3403 OPSIFIER_E2E_PROXY_PORT=28503 \
 *   OPSIFIER_E2E_EMAIL=... OPSIFIER_E2E_PASSWORD=... \
 *   bunx vitest run apps/server/src/features/registry/registry.e2e.test.ts
 */
const enabled = process.env.OPSIFIER_E2E === "1";
const PORT = Number(process.env.OPSIFIER_E2E_PROXY_PORT ?? 443);
const PROJECT = `e2e-registry-${Date.now().toString(36)}`;
const HOST = `${PROJECT}.example.test`;
const SERVICE = `/projects/${PROJECT}/services/images`;
const REGISTRY = `${SERVICE}/registry`;
const SLOW = 300_000;
/** Longer than the minute Zot gives a request when it isn't told otherwise. */
const SLOW_LINE_MS = 70_000;
/** Past the minute the panel remembers what the images take. */
const COUNTED_AGAIN_MS = 61_000;

const MANIFEST = "application/vnd.docker.distribution.manifest.v2+json";
const CONFIG = "application/vnd.docker.container.image.v1+json";
const LAYER = "application/vnd.docker.image.rootfs.diff.tar.gzip";

const { api, signIn } = e2ePanel(`${process.env.OPSIFIER_E2E_URL ?? "http://127.0.0.1:3403"}/api/v1`);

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
  { body, type, sentOverMs = 0, stalledMs = 0 }: Asked = {},
): Promise<Reply> {
  const headers = {
    host: HOST,
    accept: MANIFEST,
    ...(as === null
      ? {}
      : { authorization: `Basic ${Buffer.from(`${as.name}:${as.password}`).toString("base64")}` }),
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
  manifest: Buffer;
  digest: string;
  blobs: Array<{ type: string; bytes: Buffer }>;
}

/** An image no other has a layer of, unless it is given one, with its manifest written as Docker writes it. */
function newImage(layer: Buffer = randomBytes(64_000)): Image {
  const packed = gzipSync(layer);
  const created = "2026-05-01T08:00:00Z";
  const config = Buffer.from(
    JSON.stringify({
      architecture: "amd64",
      os: "linux",
      created,
      config: { Labels: { mark: randomBytes(8).toString("hex") } },
      rootfs: { type: "layers", diff_ids: [digestOf(layer)] },
      history: [{ created, created_by: "a test" }],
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
      { schemaVersion: 2, mediaType: MANIFEST, config: part(CONFIG, config), layers: [part(LAYER, packed)] },
      null,
      3,
    ),
  );
  return {
    manifest,
    digest: digestOf(manifest),
    blobs: [
      { type: CONFIG, bytes: config },
      { type: LAYER, bytes: packed },
    ],
  };
}

/** What `docker push` does. */
async function push(
  as: Identity,
  name: string,
  tag: string,
  image: Image,
  { layerOverMs = 0 } = {},
): Promise<Reply> {
  for (const { bytes, type } of image.blobs) {
    const started = await ask(as, "POST", `/v2/${name}/blobs/uploads/`);
    expect(started.status, started.body.toString()).toBe(202);
    const { pathname, search } = new URL(started.headers.location ?? "", `https://${HOST}`);
    const digest = `${search === "" ? "?" : `${search}&`}digest=${digestOf(bytes)}`;
    const sent = await ask(as, "PUT", `${pathname}${digest}`, {
      body: bytes,
      type: "application/octet-stream",
      sentOverMs: type === LAYER ? layerOverMs : 0,
    });
    expect(sent.status, sent.body.toString()).toBe(201);
  }
  const answer = await ask(as, "PUT", `/v2/${name}/manifests/${tag}`, {
    body: image.manifest,
    type: MANIFEST,
  });
  expect(answer.status, answer.body.toString()).toBe(201);
  return answer;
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
async function given(name: string, level: "pull" | "push", images: string[]): Promise<Identity> {
  const made = await api<RegistryAccessWithPassword>(`${REGISTRY}/accesses`, "POST", { name, level, images });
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
});
