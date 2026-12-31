import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type ActionPage,
  type CreatedApiKey,
  type DomainList,
  MAX_REGISTRY_IMAGES,
  type RegistryAccessWithPassword,
  type RegistryCopies,
  type RegistryCopy,
  type RegistryImageDetail,
  type RegistryOverview,
  type ServiceDetail,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  apiErrorOf,
  authPost,
  call,
  signInMember,
  TEST_EMAIL,
  TEST_ORIGIN,
  TEST_PASSWORD,
} from "../../../testing/harness";
import { registrySettingsDir } from "../../services/compile/registry";
import { serviceRedactor } from "../../services/masking";
import { findService } from "../../services/repo";
import { findImages } from "../images-folder";
import { requireRegistry } from "../record";
import { LIST_OF_IMAGES } from "../simulated-zot";
import { REGISTRY_COPY_PASSWORD_CONTEXT } from "../spec";
import { PROJECT, REGISTRY, REGISTRY_URL, type RegistryTestContext, setupRegistryTests } from "../testing";
import { copierOf, stopCopying } from "./copier";
import { listCopies } from "./health";
import { keeperOf } from "./keeper";
import { Listings, listingsOf } from "./listing";
import { stateOf } from "./service";
import { type Listing, MAX_LISTING_BYTES, NOTHING_KNOWN } from "./wire";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const COPY = "images-2";
const COPY_URL = `/projects/${PROJECT}/services/${COPY}/registry`;
const COPIES = `${REGISTRY_URL}/copies`;

let test: RegistryTestContext;
/** Somebody has to sign in again after some days. */
let cookie: string;

const api = <T = unknown>(path: string, method = "GET", body?: unknown) =>
  call<T>(test.context.app, `/api/v1${path}`, {
    method,
    ...(body === undefined ? {} : { body }),
    cookie,
    origin: TEST_ORIGIN,
  });
const serviceUrl = (name: string) => `/projects/${PROJECT}/services/${name}`;
const ago = (days: number) => new Date(test.context.deps.now() - days * DAY).toISOString();
const recordOf = (name: string) =>
  requireRegistry(test.context.deps, { projectName: PROJECT, serviceName: name });
const idOf = (name: string) => findService(test.context.deps.db, PROJECT, name)?.id ?? "";
const versionsOf = (name: string, image = "team/site") => test.zot(name).images.get(image) ?? [];
const tagsOf = (name: string, image?: string) =>
  versionsOf(name, image)
    .map(({ tag }) => tag)
    .sort();
const versionOf = (name: string, tag: string) => versionsOf(name).find((one) => one.tag === tag);
const fileOf = (name: string, file: string) =>
  join(registrySettingsDir(test.context.deps.config.dataDir, PROJECT, name), file);
/** All there is of an image, whatever its tags name: its manifests, then its files. */
const partsOf = (name: string, image = "team/site") => {
  const { manifests, files } = test.zot(name).contentsOf(image);
  return [manifests, files].map((parts) => [...parts.keys()].sort());
};
const activity = async () => (await api<ActionPage>("/actions?limit=100")).body.items;

async function finished(id: string) {
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    const { body } = await api<{ status: string; log: string }>(`/actions/${id}`);
    if (body.status !== "queued" && body.status !== "running") {
      return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("The action did not finish");
}

async function run(path: string, method = "POST", body?: unknown) {
  const accepted = await api<{ id: string }>(path, method, body);
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
  const ended = await finished(accepted.body.id);
  expect(ended.status, ended.log).toBe("succeeded");
}

async function look(url = COPIES): Promise<RegistryCopies> {
  const { status, body } = await api<RegistryCopies>(url);
  expect(status, JSON.stringify(body)).toBe(200);
  return body;
}

async function theCopy(): Promise<RegistryCopy> {
  const [copy] = (await look(`${COPY_URL}/copies`)).copies;
  if (copy === undefined) {
    throw new Error("There is no copy");
  }
  return copy;
}

/** What happens every five minutes, until the copy has done what comes of it. */
async function turn(name = COPY): Promise<void> {
  await keeperOf(test.context.deps).run();
  await copierOf(test.context.deps).settled(idOf(name));
}

async function makeCopy(name = COPY): Promise<void> {
  const made = await api<RegistryCopies>(COPIES, "POST", { name });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const { body } = await api<ServiceDetail>(serviceUrl(name));
  if (body.activeAction !== null) {
    await finished(body.activeAction.id);
  }
  await turn(name);
}

async function later(ms: number): Promise<void> {
  test.context.advance(ms);
  const login = await authPost(test.context.app, "login", { email: TEST_EMAIL, password: TEST_PASSWORD });
  cookie = login.cookie ?? "";
}

beforeEach(async () => {
  test = await setupRegistryTests();
  ({ cookie } = test);
  await test.deployRegistry();
  const zot = test.zot();
  zot.push("team/site", "v1", { pushedAt: ago(9), bytes: 200_000_000 });
  zot.push("team/site", "v2", { pushedAt: ago(2), bytes: 210_000_000, arch: ["amd64", "arm64"] });
  zot.push("team/api", "v7", { pushedAt: ago(1) });
});

afterEach(() => test.close());

describe("a copy of a registry", () => {
  it("is up to date with an original that has nothing yet", async () => {
    test.zot().images.clear();
    await makeCopy();
    expect(await theCopy()).toMatchObject({ state: "current", missing: { versions: 0, bytes: 0 } });
  });

  it("has everything only once it was compared after the last version came", () => {
    const at = ago(0);
    const all = { ...NOTHING_KNOWN, comparedAt: at, missing: { versions: 0, bytes: 0 } };
    expect(stateOf(NOTHING_KNOWN)).toBe("waiting");
    expect(stateOf(all)).toBe("copying");
    expect(stateOf({ ...all, currentAt: at })).toBe("current");
    expect(stateOf({ ...all, currentAt: at }, true)).toBe("copying");
    expect(stateOf({ ...all, currentAt: at, missing: { versions: 2, bytes: 9 } })).toBe("copying");
    expect(stateOf({ ...all, currentAt: at, problem: "full" })).toBe("late");
  });

  it("gets everything the original has, as it is there", async () => {
    await makeCopy();
    expect([tagsOf(COPY), tagsOf(COPY, "team/api")]).toEqual([["v1", "v2"], ["v7"]]);
    expect(versionOf(COPY, "v2")?.digest).toBe(versionOf(REGISTRY, "v2")?.digest);

    const copies = await look();
    expect(copies).toMatchObject({
      role: "original",
      original: { project: PROJECT, service: REGISTRY, node: null, state: "answering", versions: 3 },
      copies: [
        {
          project: PROJECT,
          service: COPY,
          node: null,
          state: "current",
          sameServer: true,
          problem: null,
          missing: { versions: 0, bytes: 0 },
          versions: 3,
          leaving: 0,
          stopped: null,
          onlyHereTotal: 0,
        },
      ],
      hidden: 0,
      switching: null,
    });
    // Asked of the copy, the answer is the same, but for what that one is.
    const asked = await look(`${COPY_URL}/copies`);
    expect({ ...asked, places: [] }).toEqual({ ...copies, places: [], role: "copy" });
    expect(asked.places).toMatchObject([{ node: "main", sameServer: true, obstacle: null }]);
    expect((await api<RegistryOverview>(COPY_URL)).body).toMatchObject({
      copyOf: { project: PROJECT, service: REGISTRY },
      address: null,
      accesses: { total: 0 },
    });
    expect((await test.overview()).copyOf).toBeNull();
  });

  it("then gets what is new, and what was sent again, without a download for the rest", async () => {
    await makeCopy();
    const downloads = () => versionsOf(REGISTRY).map(({ tag, downloads: count }) => [tag, count]);
    expect(downloads()).toEqual([
      ["v1", 1],
      ["v2", 1],
    ]);
    await turn();
    await later(2 * HOUR);
    await turn();
    expect(downloads()).toEqual([
      ["v1", 1],
      ["v2", 1],
    ]);

    test.zot().push("team/site", "v2", { pushedAt: ago(0) });
    test.zot().push("team/site", "v3", { pushedAt: ago(0) });
    await turn();
    expect(tagsOf(COPY)).toEqual(["v1", "v2", "v3"]);
    expect(versionOf(COPY, "v2")?.digest).toBe(versionOf(REGISTRY, "v2")?.digest);
    expect(await theCopy()).toMatchObject({ state: "current", versions: 4 });
  });

  it("gets what it is told of while it is at work, and is not up to date until then", async () => {
    const { deps } = test.context;
    const copier = copierOf(deps);
    const follow = vi.spyOn(copier, "follow");
    await makeCopy();
    const [id = "", request] = follow.mock.lastCall ?? [];
    const tell = (listing: Listing) => request !== undefined && copier.follow(id, { ...request, listing });
    const listed = () => listingsOf(deps).read(recordOf(REGISTRY));

    test.zot().images.set(
      "team/site",
      versionsOf(REGISTRY).filter(({ tag }) => tag !== "v1"),
    );
    await turn();
    await later(8 * DAY);
    const before = await listed();
    test.zot().push("team/site", "v3", { pushedAt: ago(0) });
    const after = await listed();

    // It takes v1 away once it was compared for the last time.
    const zot = test.zot(COPY);
    const answer = zot.answer.bind(zot);
    const said: string[] = [];
    zot.answer = (asked) => {
      if (asked.method === "DELETE" && said.length === 0) {
        said.push(stateOf(copier.progressOf(id), copier.isBehind(id)));
        tell(after);
        said.push(stateOf(copier.progressOf(id), copier.isBehind(id)));
      }
      return answer(asked);
    };
    tell(before);
    await copier.settled(id);
    expect(said).toEqual(["current", "copying"]);
    expect(tagsOf(COPY)).toEqual(["v2", "v3"]);
    expect(await theCopy()).toMatchObject({ state: "current", versions: 3 });
  });

  it("has them all, with more images than a page of the panel goes through", async () => {
    const original = test.zot();
    for (let index = 0; index <= MAX_REGISTRY_IMAGES; index += 1) {
      original.push(`many/image-${index}`, "v1", { pushedAt: ago(1 + index / MAX_REGISTRY_IMAGES) });
    }
    await makeCopy();
    expect(await theCopy()).toMatchObject({ state: "current", versions: MAX_REGISTRY_IMAGES + 4 });
    expect([...test.zot(COPY).images.keys()].sort()).toEqual([...original.images.keys()].sort());
  }, 60_000);

  it("is late, and takes no place, when its original has more versions than can be told", async () => {
    await makeCopy();
    const { read } = Listings.prototype;
    vi.spyOn(Listings.prototype, "read").mockImplementation(async function (this: Listings, record, options) {
      const listing = await read.call(this, record, options);
      return record.name === REGISTRY ? { ...listing, bytes: MAX_LISTING_BYTES + 1 } : listing;
    });
    test.zot().push("team/site", "v3", { pushedAt: ago(0) });
    await turn();
    expect(await theCopy()).toMatchObject({ state: "late", problem: "too-many", versions: 3 });
    const asked = await api<{ id: string }>(`${COPY_URL}/copy/switch`, "POST", { confirm: COPY });
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    const { status, log } = await finished(asked.body.id);
    expect([status, log]).toEqual([
      "failed",
      expect.stringContaining("has too many versions to be compared"),
    ]);
    expect((await look()).original.service).toBe(REGISTRY);
    vi.restoreAllMocks();
    await turn();
    expect(await theCopy()).toMatchObject({ state: "current", versions: 4 });
  });

  it("goes on after the panel started again, with what it knew of its original", async () => {
    await makeCopy();
    test.zot().images.delete("team/api");
    await turn();
    expect(await theCopy()).toMatchObject({ leaving: 1 });

    stopCopying(test.context.deps);
    expect(await theCopy()).toMatchObject({ state: "waiting", leaving: 0, comparedAt: null });
    expect((await theCopy()).currentAt).not.toBeNull();
    await turn();
    expect(await theCopy()).toMatchObject({ state: "current", leaving: 1 });
  });

  it("lets nobody in and answers on no address, and its original lets it do nothing but read", async () => {
    await test.createAccess("builder", { images: ["*"], level: "push" });
    await makeCopy();
    const own = JSON.parse(readFileSync(fileOf(COPY, "config.json"), "utf8"));
    expect(Object.keys(own.http.accessControl.repositories)).toEqual([
      expect.stringMatching(/^opsifier-check\//),
    ]);
    expect((await api<unknown[]>(`${serviceUrl(COPY)}/domains`)).body).toMatchObject({ domains: [] });

    const { copyOf } = recordOf(COPY).spec.registry;
    const password = test.context.deps.secrets.unseal(
      copyOf?.sealedPassword ?? "",
      REGISTRY_COPY_PASSWORD_CONTEXT,
    );
    const user = `opsifier-copy-${idOf(COPY)}`;
    expect(test.as(user, password, "GET", "/v2/team/site/manifests/v1").status).toBe(200);
    expect(test.as(user, password, "POST", "/v2/team/site/blobs/uploads/").status).toBe(403);
    expect(test.as(user, password, "DELETE", "/v2/team/site/manifests/v1").status).toBe(403);
  });

  it("keeps the password it reads with in one file nobody else reads, and shows it nowhere", async () => {
    await makeCopy();
    const source = fileOf(COPY, "source.json");
    expect(statSync(source).mode & 0o777).toBe(0o600);
    const [[place, account]] = Object.entries(
      JSON.parse(readFileSync(source, "utf8")) as Record<string, { username: string; password: string }>,
    ) as [[string, { username: string; password: string }]];
    expect([place, account.username]).toEqual([`${PROJECT}-${REGISTRY}:5000`, `opsifier-copy-${idOf(COPY)}`]);
    expect(account.password.length).toBeGreaterThanOrEqual(20);
    expect(existsSync(fileOf(REGISTRY, "source.json"))).toBe(false);
    expect(readFileSync(fileOf(COPY, "config.json"), "utf8")).not.toContain(account.password);
    const redactor = serviceRedactor(test.context.deps, { projectName: PROJECT, serviceName: COPY });
    expect(redactor.apply(`the password is ${account.password}.`)).not.toContain(account.password);

    const told = await Promise.all(
      [
        COPIES,
        `${COPY_URL}/copies`,
        COPY_URL,
        REGISTRY_URL,
        serviceUrl(COPY),
        serviceUrl(REGISTRY),
        "/actions?limit=100",
        ...(await activity()).map(({ id }) => `/actions/${id}`),
      ].map((path) => api(path)),
    );
    expect(told.every(({ status }) => status === 200)).toBe(true);
    const { copyOf } = recordOf(COPY).spec.registry;
    for (const secret of [account.password, copyOf?.sealedPassword ?? "", copyOf?.passwordHash ?? ""]) {
      expect(JSON.stringify(told)).not.toContain(secret);
    }
    const asked = test.context.docker.execs.map(({ options }) => options);
    expect(JSON.stringify(asked)).not.toContain(account.password);
  });
});

describe("a version that is a list of images", () => {
  /** The images that a version is a list of, by digest. */
  const listedIn = (tag: string): string[] => {
    const list = test.zot().contentsOf("team/site").manifests;
    const { manifests } = JSON.parse(list.get(versionOf(REGISTRY, tag)?.digest ?? "")?.text ?? "") as {
      manifests: Array<{ digest: string }>;
    };
    return manifests.map(({ digest }) => digest);
  };

  it("is there only with all that it names, a list in a list included", async () => {
    const zot = test.zot();
    zot.push("team/site", "attested", { pushedAt: ago(1), attested: true });
    const digest = versionOf(REGISTRY, "v2")?.digest ?? "";
    const size = zot.contentsOf("team/site").manifests.get(digest)?.text.length;
    const manifests = [{ mediaType: LIST_OF_IMAGES, digest, size }];
    const text = JSON.stringify({ schemaVersion: 2, mediaType: LIST_OF_IMAGES, manifests });
    zot.put("team/site", "nested", { type: LIST_OF_IMAGES, text }, ago(1));

    await makeCopy();
    expect(partsOf(COPY)).toEqual(partsOf(REGISTRY));
    expect(partsOf(COPY).map(({ length }) => length)).toEqual([8, 11]);
    expect(await theCopy()).toMatchObject({
      state: "current",
      versions: 5,
      missing: { versions: 0, bytes: 0 },
    });
    // Each was read whole, and counts as downloaded once.
    expect(versionsOf(REGISTRY).map(({ downloads }) => downloads)).toEqual([1, 1, 1, 1]);
    const { tags } = (
      await api<RegistryImageDetail>(`${COPY_URL}/image?name=${encodeURIComponent("team/site")}`)
    ).body;
    expect(tags.find(({ tag }) => tag === "v2")?.platforms).toEqual(["linux/amd64", "linux/arm64"]);
  });

  it("is missing for as long as a part of it does not come", async () => {
    const zot = test.zot();
    const answer = zot.answer.bind(zot);
    const [, second = ""] = listedIn("v2");
    zot.answer = (request) =>
      request.path.endsWith(`/manifests/${second}`) ? { status: 500 } : answer(request);
    await makeCopy();
    const lacking = { versions: 2, missing: { versions: 1, bytes: 210_000_000 } };
    const first = await theCopy();
    expect(first).toMatchObject(lacking);
    // On a slow machine its deployment has had time to compare them once already, and this is the second time.
    expect(["copying", "late"]).toContain(first?.state);
    // Its tag is there, with what came of it.
    expect(tagsOf(COPY)).toEqual(["v1", "v2"]);
    await turn();
    expect(await theCopy()).toMatchObject({ ...lacking, state: "late", problem: "failed" });

    zot.answer = answer;
    await turn();
    expect(await theCopy()).toMatchObject({ state: "current", versions: 3, missing: { versions: 0 } });
    expect(partsOf(COPY)).toEqual(partsOf(REGISTRY));
  });

  it("is there without what its original lacks as well", async () => {
    const zot = test.zot();
    const [, second = ""] = listedIn("v2");
    zot.contentsOf("team/site").manifests.delete(second);
    zot.collect();
    await makeCopy();
    expect(await theCopy()).toMatchObject({ state: "current", versions: 3, missing: { versions: 0 } });
    expect(partsOf(COPY)).toEqual(partsOf(REGISTRY));
    expect(partsOf(COPY)[0]).not.toContain(second);
  });

  it.each([
    ["in a few hours", "waits"],
    ["before it takes the place", "switches"],
  ])("gets what its original lacked as well and was sent since, %s", async (_when, how) => {
    const zot = test.zot();
    const [, second = ""] = listedIn("v2");
    const { manifests } = zot.contentsOf("team/site");
    const { type = "", text = "" } = manifests.get(second) ?? {};
    manifests.delete(second);
    await makeCopy();
    expect(partsOf(COPY)[0]).not.toContain(second);

    zot.put("team/site", null, { type, text }, ago(0));
    const answer = zot.answer.bind(zot);
    let asked = 0;
    zot.answer = (request) => {
      asked += request.path.endsWith(second) ? 1 : 0;
      return answer(request);
    };
    if (how === "switches") {
      await run(`${COPY_URL}/copy/switch`, "POST", { confirm: COPY });
    } else {
      for (let hour = 1; hour < 6; hour += 1) {
        await later(HOUR);
        await turn();
        expect([hour, asked, (await theCopy()).state]).toEqual([hour, 0, "current"]);
      }
      await later(HOUR);
      await turn();
      expect(await theCopy()).toMatchObject({ state: "current", versions: 3 });
    }
    expect(asked).toBeGreaterThan(0);
    expect(partsOf(COPY)).toEqual(partsOf(REGISTRY));
  });

  it("is looked into once, and again after the panel started", async () => {
    await makeCopy();
    const zot = test.zot(COPY);
    const answer = zot.answer.bind(zot);
    let looked = 0;
    zot.answer = (request) => {
      looked += request.path.includes("/blobs/sha256:") ? 1 : 0;
      return answer(request);
    };
    await turn();
    expect(looked).toBe(0);

    const [, second = ""] = listedIn("v2");
    zot.contentsOf("team/site").manifests.delete(second);
    stopCopying(test.context.deps);
    await turn();
    expect(looked).toBeGreaterThan(0);
    expect(partsOf(COPY)).toEqual(partsOf(REGISTRY));
    expect(await theCopy()).toMatchObject({ state: "current", versions: 3 });
  });
});

describe("the way to an original on the same server", () => {
  it("is its address when a registry would take its name there for none", async () => {
    await test.deployRegistry("my_images");
    const domains = `${serviceUrl("my_images")}/domains`;
    const { body } = await api<DomainList>(domains);
    for (const { id } of body.domains) {
      await api(`${domains}/${id}`, "DELETE");
    }
    const copies = `${serviceUrl("my_images")}/registry/copies`;
    const refused = await api(copies, "POST", { name: COPY });
    expect([refused.status, apiErrorOf(refused)?.code]).toEqual([409, "registry_no_address"]);

    const added = await api(domains, "POST", { host: "images.example.com", port: 5000, https: true });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect((await api(copies, "POST", { name: COPY })).status).toBe(201);
    await turn();
    const source = JSON.parse(readFileSync(fileOf(COPY, "source.json"), "utf8")) as object;
    expect(Object.keys(source)).toEqual(["images.example.com"]);
  });
});

describe("what leaves the original", () => {
  it("leaves the copy seven days later, and only then", async () => {
    await makeCopy();
    test.zot().push("team/site", "v3", { pushedAt: ago(0) });
    test.zot().images.set(
      "team/site",
      versionsOf(REGISTRY).filter(({ tag }) => tag !== "v1"),
    );
    await turn();
    expect(tagsOf(COPY)).toEqual(["v1", "v2", "v3"]);
    expect(await theCopy()).toMatchObject({ state: "current", leaving: 1 });

    await later(6 * DAY);
    await turn();
    expect(tagsOf(COPY)).toEqual(["v1", "v2", "v3"]);

    await later(DAY);
    await turn();
    expect(tagsOf(COPY)).toEqual(["v2", "v3"]);
    // Only the tag left the original, which still has what it named. So has the copy.
    expect(partsOf(COPY)).toEqual(partsOf(REGISTRY));
    expect(await theCopy()).toMatchObject({ state: "current", leaving: 0, versions: 3 });
    expect((await activity()).filter(({ type }) => type === "registry.copy-removal")).toMatchObject([
      {
        title: `Take 1 version away from ${PROJECT}/${COPY}, gone from its original for 7 days`,
        actorEmail: null,
      },
    ]);
  });

  it("takes along all that only it named, once the original has none of that either", async () => {
    test.zot().push("team/site", "v3", { pushedAt: ago(0), arch: ["amd64", "arm64"], attested: true });
    await makeCopy();
    const before = partsOf(COPY);
    const deletion = { image: "team/site", tag: "v3", confirm: "v3" };
    expect((await api(`${REGISTRY_URL}/tags`, "DELETE", deletion)).status).toBe(200);
    await turn();
    expect(partsOf(COPY)).toEqual(before);
    await later(8 * DAY);
    await turn();
    for (const name of [REGISTRY, COPY]) {
      test.zot(name).collect();
    }
    expect(partsOf(COPY)).toEqual(partsOf(REGISTRY));
    expect(partsOf(COPY)).not.toEqual(before);
  });

  it("takes along what a tag named before it was sent again, once the original has none of it", async () => {
    const { deps } = test.context;
    await makeCopy();
    for (const serviceName of [REGISTRY, COPY]) {
      const images = await findImages(deps, requireRegistry(deps, { projectName: PROJECT, serviceName }));
      test.zot(serviceName).keepOn(images?.path ?? "");
    }
    const old = versionsOf(COPY).find(({ tag }) => tag === "v2")?.digest ?? "";
    const has = (name: string) => test.zot(name).contentsOf("team/site").manifests.has(old);
    test.zot().push("team/site", "v2", { pushedAt: ago(0) });
    await turn();
    expect([has(REGISTRY), has(COPY)]).toEqual([true, true]);
    // The first of these is the day it is seen without a tag. Its original goes on having it.
    for (let weeks = 0; weeks < 3; weeks += 1) {
      await later(8 * DAY);
      await turn();
    }
    expect(has(COPY)).toBe(true);
    test.zot().contentsOf("team/site").manifests.delete(old);
    await later(DAY);
    await turn();
    expect(has(COPY)).toBe(false);
    expect(tagsOf(COPY)).toEqual(tagsOf(REGISTRY));
  });

  it("stays when it is far more than usual, until somebody agrees", async () => {
    for (let at = 0; at < 60; at += 1) {
      test.zot().push("team/many", `t${at}`, { pushedAt: ago(20) });
    }
    await makeCopy();
    test.zot().images.delete("team/many");
    await turn();
    await later(8 * DAY);
    await turn();
    expect(tagsOf(COPY, "team/many")).toHaveLength(60);
    expect(await theCopy()).toMatchObject({ state: "current", stopped: 60, leaving: 60 });
    expect(listCopies(test.context.deps)).toMatchObject([{ trouble: "unusual", count: 60 }]);

    const other = await api(`${COPY_URL}/copy/removals`, "POST", { versions: 59 });
    expect([other.status, apiErrorOf(other).code]).toEqual([409, "registry_copy_changed"]);
    const agreed = await api<RegistryCopies>(`${COPY_URL}/copy/removals`, "POST", { versions: 60 });
    expect(agreed.status, JSON.stringify(agreed.body)).toBe(200);
    await copierOf(test.context.deps).settled(idOf(COPY));
    expect(tagsOf(COPY, "team/many")).toEqual([]);
    expect(await theCopy()).toMatchObject({ stopped: null, leaving: 0 });
    const said = (await activity()).filter(({ type }) => type.startsWith("registry.copy"));
    expect(said.map(({ type, actorEmail }) => [type, actorEmail])).toEqual([
      ["registry.copy-removal", null],
      ["registry.copy-agree", TEST_EMAIL],
    ]);

    // Having agreed once makes the next time no more usual.
    for (let at = 0; at < 60; at += 1) {
      test.zot().push("team/more", `t${at}`, { pushedAt: ago(20) });
    }
    await turn();
    test.zot().images.delete("team/more");
    await turn();
    await later(8 * DAY);
    await turn();
    expect(await theCopy()).toMatchObject({ stopped: 60, leaving: 60 });
  });

  it("waits for somebody however long that takes, and after the panel has started again", async () => {
    const original = test.zot();
    for (let at = 0; at < 60; at += 1) {
      original.push("team/many", `t${at}`, { pushedAt: ago(20) });
    }
    /** So many days go by, five versions are sent on each, and the copies are gone through on the last. */
    const live = async (days: number) => {
      await later(days * DAY);
      for (let at = 0; at < days * 5; at += 1) {
        const pushedAt = ago(at / 5);
        original.push("team/daily", pushedAt.replace(/\W/g, "-"), { pushedAt });
      }
      await turn();
    };
    await makeCopy();
    const lost = original.images.get("team/many") ?? [];
    original.images.delete("team/many");
    await turn();
    await live(6);
    await live(1);
    expect(await theCopy()).toMatchObject({ state: "current", stopped: 60, leaving: 60 });
    // By now, what was sent in the days since the last ones left would explain as many.
    await live(6);
    expect(await theCopy()).toMatchObject({ state: "current", stopped: 60, leaving: 60 });
    expect(tagsOf(COPY, "team/many")).toHaveLength(60);

    stopCopying(test.context.deps);
    await run(`${serviceUrl(REGISTRY)}/stop`);
    await turn();
    expect(await theCopy()).toMatchObject({ problem: "original-silent", stopped: 60 });

    // Once some are back in the original, those that are left are as many as may leave on any day.
    await run(`${serviceUrl(REGISTRY)}/start`);
    original.images.set("team/many", lost.slice(0, 20));
    await turn();
    expect(await theCopy()).toMatchObject({ state: "current", stopped: null, leaving: 0 });
    expect(tagsOf(COPY, "team/many")).toHaveLength(20);
  });

  it("does not take the copy along when that is everything, or the registry itself", async () => {
    await makeCopy();
    const { images } = test.zot();
    const before = new Map(images);
    images.clear();
    await turn();
    await later(8 * DAY);
    await turn();
    expect(await theCopy()).toMatchObject({ state: "late", problem: "original-empty", versions: 3 });
    expect(tagsOf(COPY)).toEqual(["v1", "v2"]);

    for (const [image, tags] of before) {
      images.set(image, tags);
    }
    await turn();
    expect(await theCopy()).toMatchObject({ state: "current", problem: null, leaving: 0 });

    await run(serviceUrl(REGISTRY), "DELETE", { confirm: REGISTRY });
    expect(await theCopy()).toMatchObject({ state: "late", problem: "original-gone", versions: 3 });
    await turn();
    expect(tagsOf(COPY)).toEqual(["v1", "v2"]);
    const { original, copies, places } = await look(`${COPY_URL}/copies`);
    expect(original).toMatchObject({ service: REGISTRY, state: "gone", address: null });
    expect(copies).toMatchObject([{ state: "late", problem: "original-gone", versions: 3 }]);
    expect(places).toEqual([]);
  });
});

describe("the file of what a copy knew of its original", () => {
  it.each([
    ["gone", null],
    ["cut short", '{"of":"'],
    ["of another registry", JSON.stringify({ of: "another", images: { "team/site": {} } })],
  ])("has the copy take nothing away once it is %s", async (_, text) => {
    await makeCopy();
    const { images } = test.zot();
    images.set(
      "team/site",
      versionsOf(REGISTRY).filter(({ tag }) => tag !== "v1"),
    );
    await turn();
    expect(await theCopy()).toMatchObject({ leaving: 1, onlyHereTotal: 0 });

    stopCopying(test.context.deps);
    const folder = await findImages(test.context.deps, recordOf(COPY));
    const place = join(folder?.path ?? "", ".opsifier-copy.json");
    if (text === null) {
      rmSync(place);
    } else {
      writeFileSync(place, text);
    }
    for (const days of [8, 30]) {
      await later(days * DAY);
      await turn();
      expect(tagsOf(COPY)).toEqual(["v1", "v2"]);
      // Nothing says any more that its original ever had it: that is for somebody to delete.
      expect(await theCopy()).toMatchObject({ state: "current", leaving: 0, onlyHereTotal: 1 });
    }
    expect(JSON.parse(readFileSync(place, "utf8")).of).toBe(idOf(REGISTRY));
  });
});

describe("a file that can't be written beside the images of a copy", () => {
  it("makes the copy late, keeps it from taking the place, and is written once it can be", async () => {
    await makeCopy();
    const folder = await findImages(test.context.deps, recordOf(COPY));
    const place = join(folder?.path ?? "", ".opsifier-copy.json");
    // A folder with something in it can't be replaced by a file.
    rmSync(place);
    mkdirSync(join(place, "in-the-way"), { recursive: true });
    test.zot().push("team/site", "v3", { pushedAt: ago(0) });
    await turn();
    expect(await theCopy()).toMatchObject({ state: "late", problem: "failed" });
    await turn();
    expect(await theCopy()).toMatchObject({ state: "late", problem: "failed" });

    const asked = await api<{ id: string }>(`${COPY_URL}/copy/switch`, "POST", { confirm: COPY });
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    const { status, log } = await finished(asked.body.id);
    expect([status, log]).toEqual([
      "failed",
      expect.stringContaining("can't be brought up to date (failed)"),
    ]);
    expect((await look()).original.service).toBe(REGISTRY);

    // What the switch left under way ends first: the next turn would only wait for that one.
    await turn();
    rmSync(place, { recursive: true });
    await turn();
    expect(await theCopy()).toMatchObject({ state: "current", problem: null, versions: 4 });
    expect(JSON.parse(readFileSync(place, "utf8")).of).toBe(idOf(REGISTRY));
  });
});

describe("what is in the way of a copy", () => {
  it("is said, and it goes on by itself once it is not any more", async () => {
    await makeCopy();
    await run(`${serviceUrl(REGISTRY)}/stop`);
    await turn();
    expect(await theCopy()).toMatchObject({ state: "late", problem: "original-silent", versions: 3 });
    expect((await look()).original.state).toBe("silent");
    expect(tagsOf(COPY)).toEqual(["v1", "v2"]);

    await run(`${serviceUrl(REGISTRY)}/start`);
    test.zot().push("team/site", "v3", { pushedAt: ago(0) });
    await turn();
    expect(await theCopy()).toMatchObject({ state: "current", problem: null, versions: 4 });

    await run(`${serviceUrl(COPY)}/stop`);
    await later(HOUR);
    await turn();
    expect(await theCopy()).toMatchObject({ state: "late", problem: "silent" });
    await run(`${serviceUrl(COPY)}/start`);
    await turn();
    expect(await theCopy()).toMatchObject({ state: "current" });
  });

  it("is worth a word after a day, and no more once it is over", async () => {
    await makeCopy();
    const { deps } = test.context;
    expect(listCopies(deps)).toMatchObject([
      { projectName: PROJECT, name: COPY, trouble: null, problem: null, count: 0 },
    ]);
    await run(`${serviceUrl(REGISTRY)}/stop`);
    await later(23 * HOUR);
    await turn();
    expect(listCopies(deps)).toMatchObject([{ trouble: null, problem: "original-silent" }]);
    await later(HOUR);
    expect(listCopies(deps)).toMatchObject([{ trouble: "late", problem: "original-silent" }]);
    await run(`${serviceUrl(REGISTRY)}/start`);
    await turn();
    expect(listCopies(deps)).toMatchObject([{ trouble: null, problem: null }]);
  });

  it("is not a first copy that takes days, for as long as versions come", async () => {
    await makeCopy();
    const { deps } = test.context;
    const id = idOf(COPY);
    const copier = copierOf(deps);
    Object.assign(copier.progressOf(id), { currentAt: null, missing: { versions: 9000, bytes: 9 } });
    await later(23 * HOUR);
    expect(listCopies(deps)).toMatchObject([{ trouble: null, count: 9000 }]);
    await later(2 * HOUR);
    expect(listCopies(deps)).toMatchObject([{ trouble: "late", count: 9000, currentAt: null }]);
  });

  it("is a password the original does not know, or versions that do not come", async () => {
    await makeCopy();
    const zot = test.zot();
    zot.push("team/site", "v3", { pushedAt: ago(0) });
    const answer = zot.answer.bind(zot);
    const only = (status: number, when: (path: string, user: string) => boolean): void => {
      zot.answer = (request) => {
        const user = Buffer.from(request.headers.authorization?.split(" ")[1] ?? "", "base64").toString();
        return when(request.path, user) ? { status } : answer(request);
      };
    };
    only(401, (_path, user) => user.startsWith("opsifier-copy-"));
    await turn();
    expect(await theCopy()).toMatchObject({
      state: "late",
      problem: "refused",
      missing: { versions: 1 },
    });
    only(500, (path) => path.endsWith("/manifests/v3"));
    await turn();
    expect(await theCopy()).toMatchObject({ state: "late", problem: "failed", missing: { versions: 1 } });
    zot.answer = answer;
    await turn();
    expect(await theCopy()).toMatchObject({ state: "current", problem: null });
  });

  it("does not stop the other versions, when it is about one", async () => {
    const zot = test.zot();
    const answer = zot.answer.bind(zot);
    zot.answer = (request) => (request.path.endsWith("/manifests/v2") ? { status: 500 } : answer(request));
    await makeCopy();
    expect([tagsOf(COPY), tagsOf(COPY, "team/api")]).toEqual([["v1"], ["v7"]]);
    expect(await theCopy()).toMatchObject({ state: "copying", problem: null, missing: { versions: 1 } });
  });

  it("is a disk with no room left for what it lacks", async () => {
    await test.close();
    test = await setupRegistryTests({ env: { OPSIFIER_HELPER_IMAGE: "helper:1" } });
    ({ cookie } = test);
    await test.deployRegistry();
    let freeKb = 1_000_000;
    test.context.docker.helperResult = ({ command }) => ({
      exitCode: 0,
      stdout: `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sdb1 9000000 400 ${freeKb} 40% ${command.at(-1)}\n`,
      stderr: "",
    });
    test.zot().push("team/site", "v1", { pushedAt: ago(2), bytes: 900_000_000 });
    await makeCopy();
    expect(await theCopy()).toMatchObject({
      state: "late",
      problem: "full",
      missing: { versions: 1, bytes: 900_000_000 },
    });
    expect(listCopies(test.context.deps)).toMatchObject([{ trouble: "full", problem: "full", count: 1 }]);
    freeKb = 9_000_000;
    await turn();
    expect(await theCopy()).toMatchObject({ state: "current", problem: null });
  });
});

describe("a registry that is a copy", () => {
  beforeEach(() => makeCopy());

  it("takes no access, no rule and no address of its own", async () => {
    const access = { name: "builder", level: "push", images: ["*"] };
    const refused = await Promise.all([
      api(`${COPY_URL}/accesses`, "POST", access),
      api(`${COPY_URL}/cleanup`, "PUT", { rules: [] }),
      api(`${serviceUrl(COPY)}/domains`, "POST", { host: "other.example.com", port: 5000 }),
      api(`${COPY_URL}/copies`, "POST", { name: "images-3" }),
    ]);
    expect(refused.map((answer) => [answer.status, apiErrorOf(answer).code])).toEqual(
      Array.from({ length: 4 }, () => [409, "registry_is_copy"]),
    );
  });

  it("gives up only the versions its original never had", async () => {
    test.zot(COPY).push("team/mine", "old", { pushedAt: ago(50) });
    await turn();
    // What is said of its images is read again within the hour.
    expect(await theCopy()).toMatchObject({
      onlyHereTotal: 1,
      onlyHere: [{ image: "team/mine", tag: "old" }],
    });
    const drop = (image: string, tag: string) =>
      api(`${COPY_URL}/tags`, "DELETE", { image, tag, confirm: tag });
    const kept = await drop("team/site", "v1");
    expect([kept.status, apiErrorOf(kept).code]).toEqual([409, "registry_is_copy"]);
    const gone = await drop("team/mine", "old");
    expect(gone.status, JSON.stringify(gone.body)).toBe(200);
    expect(tagsOf(COPY, "team/mine")).toEqual([]);
    await turn();
    expect(await theCopy()).toMatchObject({ onlyHereTotal: 0 });
  });

  it("loses its account when it is deleted, and nothing else changes for the original", async () => {
    const user = `opsifier-copy-${idOf(COPY)}`;
    const accounts = () => readFile(fileOf(REGISTRY, "htpasswd"), "utf8");
    expect(await accounts()).toContain(user);
    await run(serviceUrl(COPY), "DELETE", { confirm: COPY });
    await keeperOf(test.context.deps).run();
    expect(await accounts()).not.toContain(user);
    expect(await look()).toMatchObject({ role: "original", copies: [] });
    expect(tagsOf(REGISTRY)).toEqual(["v1", "v2"]);
    expect(listCopies(test.context.deps)).toEqual([]);
  });

  it("is found again under another name, as its original is", async () => {
    for (const [name, renamed] of [
      [REGISTRY, "depot"],
      [COPY, "spare"],
    ] as const) {
      await run(`${serviceUrl(name)}/stop`);
      const move = await api<ServiceDetail>(`${serviceUrl(name)}/rename`, "POST", {
        projectName: PROJECT,
        name: renamed,
      });
      expect(move.status, JSON.stringify(move.body)).toBe(200);
      expect(await finished(move.body.activeAction?.id ?? "")).toMatchObject({ status: "succeeded" });
      await run(`${serviceUrl(renamed)}/start`);
    }
    test.zot("depot").push("team/site", "v3", { pushedAt: ago(0) });
    await turn("spare");
    expect(tagsOf("spare")).toEqual(["v1", "v2", "v3"]);
    expect(await look(`/projects/${PROJECT}/services/spare/registry/copies`)).toMatchObject({
      role: "copy",
      original: { service: "depot", state: "answering" },
      copies: [{ service: "spare", state: "current" }],
    });
    expect(Object.keys(JSON.parse(readFileSync(fileOf("spare", "source.json"), "utf8")))).toEqual([
      `${PROJECT}-depot:5000`,
    ]);
  });

  it("is an ordinary registry in a copy of its project, and so is its original", async () => {
    const made = await api<{ id: string }>(`/projects/${PROJECT}/duplicate`, "POST", { name: "shop-2" });
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
    await finished((made.body as { action?: { id: string } }).action?.id ?? made.body.id);
    const { deps } = test.context;
    for (const name of [REGISTRY, COPY]) {
      const { registry } = requireRegistry(deps, { projectName: "shop-2", serviceName: name }).spec;
      expect(registry).toMatchObject({ copyOf: null, copies: [], accesses: [] });
    }
    await turn();
    expect((await look()).copies.map(({ project, service }) => [project, service])).toEqual([
      [PROJECT, COPY],
    ]);
  });

  it("knows the dates of its original, in a file beside the images", async () => {
    const images = await findImages(test.context.deps, recordOf(COPY));
    const place = join(images?.path ?? "", ".opsifier-copy.json");
    expect(statSync(place).mode & 0o777).toBe(0o600);
    const ledger = JSON.parse(readFileSync(place, "utf8"));
    expect(ledger.of).toBe(idOf(REGISTRY));
    expect(ledger.images["team/site"].v1).toMatchObject({ sentAt: ago(9), goneSince: null });
    expect(versionOf(COPY, "v1")?.pushedAt).not.toBe(ago(9));
  });
});

describe("who makes a copy", () => {
  it("is a maintainer of the project, and everybody in it can see", async () => {
    await makeCopy();
    const asked = async (role: "viewer" | "operator" | "maintainer") => {
      const member = await signInMember(test.context.app, cookie, `${role}@example.com`, [
        { project: PROJECT, role },
      ]);
      const ask = async (method: string, path: string, body?: unknown) =>
        (
          await call(test.context.app, `/api/v1${path}`, {
            method,
            body,
            cookie: member,
            origin: TEST_ORIGIN,
          })
        ).status;
      return [
        await ask("GET", COPIES),
        await ask("POST", `${COPY_URL}/copy/check`),
        await ask("POST", COPIES, { name: `${role}s` }),
        await ask("POST", `${COPY_URL}/copy/removals`, { versions: 3 }),
      ];
    };
    expect(await asked("viewer")).toEqual([200, 403, 403, 403]);
    expect(await asked("operator")).toEqual([200, 200, 403, 403]);
    expect(await asked("maintainer")).toEqual([200, 200, 201, 409]);
  });

  it("is somebody signed in, never a key, which can only look", async () => {
    await makeCopy();
    const key = await api<CreatedApiKey>("/me/api-keys", "POST", { name: "program", level: "write" });
    const withKey = async (method: string, path: string, body?: unknown) => {
      const headers = { authorization: `Bearer ${key.body.token}` };
      return (await call(test.context.app, `/api/v1${path}`, { method, body, headers })).status;
    };
    expect([await withKey("GET", COPIES), await withKey("POST", `${COPY_URL}/copy/check`)]).toEqual([
      200, 200,
    ]);
    expect([
      await withKey("POST", COPIES, { name: "other" }),
      await withKey("POST", `${COPY_URL}/copy/removals`, { versions: 0 }),
    ]).toEqual([403, 403]);
  });

  it("makes three at most, each under a name that is free", async () => {
    for (const name of ["images-2", "images-3", "images-4"]) {
      await makeCopy(name);
    }
    expect((await look()).copies.map(({ service, state }) => [service, state])).toEqual([
      ["images-2", "current"],
      ["images-3", "current"],
      ["images-4", "current"],
    ]);
    const full = await api(COPIES, "POST", { name: "images-5" });
    expect([full.status, apiErrorOf(full).code]).toEqual([409, "registry_copies_full"]);
    await run(serviceUrl("images-4"), "DELETE", { confirm: "images-4" });
    const taken = await api(COPIES, "POST", { name: "images-3" });
    expect(taken.status).toBe(409);
    expect((await api(COPIES, "POST", { name: "images-5" })).status).toBe(201);
  });
});

describe("the accesses of the original", () => {
  it("do not show the account of a copy", async () => {
    await test.createAccess("builder", { images: ["*"], level: "push" });
    await makeCopy();
    const { accesses } = (
      await api<{ accesses: RegistryAccessWithPassword["access"][] }>(`${REGISTRY_URL}/accesses`)
    ).body;
    expect(accesses.map(({ name }) => name)).toEqual(["builder"]);
    expect((await test.overview()).accesses).toMatchObject({ total: 1 });
  });
});
