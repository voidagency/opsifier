import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ActionEntry,
  ActionPage,
  CreatedApiKey,
  RegistryCleanup,
  RegistryCleanupList,
  RegistryCleanupPreview,
  RegistryCleanupRequest,
  RegistryTagFamilies,
  ServiceDetail,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DockerDriverError } from "../../../core/docker";
import {
  apiErrorOf,
  authPost,
  call,
  signInMember,
  TEST_EMAIL,
  TEST_ORIGIN,
  TEST_PASSWORD,
} from "../../../testing/harness";
import { readHealth } from "../../alerts/health";
import { insertReleaseRow } from "../../releases/repo";
import { findService, saveServiceSpec } from "../../services/repo";
import { findImages } from "../images-folder";
import { requireRegistry } from "../record";
import type { ZotRequest } from "../simulated-zot";
import { PROJECT, REGISTRY, REGISTRY_URL, type RegistryTestContext, setupRegistryTests } from "../testing";
import { CleanupSchedule } from "./schedule";
import { changeCleanup } from "./settings";
import { DAY } from "./testing";
import { deletePlanned } from "./work";

const HOUR = 3_600_000;
const URL = `${REGISTRY_URL}/cleanup`;
const TARGET = { projectName: PROJECT, serviceName: REGISTRY };
const REVIEWS: RegistryCleanupRequest = {
  rules: [{ images: "*", tags: "review-*", keep: { type: "days", days: 14 } }],
};

let test: RegistryTestContext;
let schedule: CleanupSchedule;
/** Somebody has to sign in again after a night. */
let cookie: string;

const ago = (days: number) => new Date(test.context.deps.now() - days * DAY).toISOString();
const tagsOf = (image = "team/site") => (test.zot().images.get(image) ?? []).map(({ tag }) => tag).sort();
const api = <T = unknown>(path: string, method = "GET", body?: unknown) =>
  call<T>(test.context.app, `/api/v1${path}`, { method, body, cookie, origin: TEST_ORIGIN });
const read = async () => (await api<RegistryCleanup>(URL)).body;
const activity = async () => (await api<ActionPage>("/actions?limit=100")).body.items;

async function look(settings: RegistryCleanupRequest = REVIEWS): Promise<RegistryCleanupList> {
  const { status, body } = await api<RegistryCleanupPreview>(`${URL}/preview`, "POST", settings);
  expect(status, JSON.stringify(body)).toBe(200);
  if (body.status !== "ready") {
    throw new Error("The stand-in answers at once, so there is nothing to wait for");
  }
  return body;
}

const accept = (list: string | null) => api<ActionEntry>(`${URL}/acceptance`, "POST", { list });

async function finished(id: string) {
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    const { body } = await api<ActionEntry & { log: string }>(`/actions/${id}`);
    if (body.status !== "queued" && body.status !== "running") {
      return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("The action did not finish");
}

/** Has Docker say nothing of the containers of stacks, and returns what makes it talk again. */
function hushStacks(): () => void {
  const { docker } = test.context;
  const { listComposeContainers } = docker;
  docker.listComposeContainers = () => Promise.reject(new DockerDriverError("Docker is busy", 500));
  return () => {
    docker.listComposeContainers = listComposeContainers;
  };
}

/** Saves rules, looks at what they take away and agrees to it. */
async function goBy(settings: RegistryCleanupRequest = REVIEWS) {
  expect((await api(URL, "PUT", settings)).status).toBe(200);
  const list = await look(settings);
  const accepted = await accept(list.id);
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
  return { list, action: await finished(accepted.body.id) };
}

/** Lets the clock run to the next four in the morning, and what is due then be done. */
async function night(): Promise<RegistryCleanup> {
  const known = new Set((await activity()).map(({ id }) => id));
  const now = test.context.deps.now();
  test.context.advance(now - (now % DAY) + DAY + 4 * HOUR - now);
  await schedule.tick();
  cookie =
    (await authPost(test.context.app, "login", { email: TEST_EMAIL, password: TEST_PASSWORD })).cookie ?? "";
  for (const { id, type } of await activity()) {
    if (type === "registry.cleanup" && !known.has(id)) {
      await finished(id);
    }
  }
  return read();
}

beforeEach(async () => {
  test = await setupRegistryTests();
  cookie = test.cookie;
  schedule = new CleanupSchedule(test.context.deps);
  await test.deployRegistry();
  const zot = test.zot();
  zot.push("team/site", "review-1", { pushedAt: ago(30), layers: { base: 5000, one: 10 } });
  zot.push("team/site", "review-2", { pushedAt: ago(20), layers: { base: 5000, two: 20 } });
  zot.push("team/site", "review-3", { pushedAt: ago(2), layers: { base: 5000, three: 30 } });
  zot.push("team/site", "1.0", { pushedAt: ago(300), layers: { base: 5000, four: 40 } });
});

afterEach(() => test.context.close());

describe("a registry nobody gave a rule", () => {
  it("keeps everything, and says so", async () => {
    expect(await read()).toEqual({
      rules: [],
      production: [],
      downloadedDays: 90,
      untaggedDays: null,
      state: "off",
      accepted: null,
      nextAt: null,
      last: null,
      skippedDays: 0,
    });
    await night();
    expect(tagsOf()).toEqual(["1.0", "review-1", "review-2", "review-3"]);
  });

  it("says how its tags start, for whoever writes one", async () => {
    const { body } = await api<RegistryTagFamilies>(`${URL}/tags`);
    expect(body).toMatchObject({
      status: "ready",
      versions: 4,
      images: 1,
      families: [
        { pattern: "review-*", versions: 3 },
        { pattern: "*", versions: 1 },
      ],
    });
  });
});

describe("looking at what rules take away", () => {
  it("counts the room layer by layer, and changes nothing, not even what counts as downloaded", async () => {
    const list = await look();
    expect(list).toMatchObject({
      versions: 4,
      partial: false,
      leavingTotal: 2,
      keptTotal: 0,
      rules: [{ versions: 3, leaving: 2 }],
      // One base for the four, and for each its own layer and the thousand bytes that describe it.
      usedBytes: 5000 + 10 + 20 + 30 + 40 + 4000,
      leavingBytes: 6010 + 6020,
      freedBytes: 1010 + 1020,
      silent: { count: 0, names: [] },
    });
    expect(list.leaving.map(({ tag, rule }) => [tag, rule])).toEqual([
      ["review-1", 0],
      ["review-2", 0],
    ]);
    expect(list.id).toEqual(expect.any(String));
    expect(tagsOf()).toHaveLength(4);
    expect(test.zot().images.get("team/site")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tag: "review-1", downloads: 0, downloadedAt: null }),
      ]),
    );
    expect((await read()).state).toBe("off");
  });

  it("counts from the day a version got its tag, and a tag sent again from what it names now", async () => {
    const zot = test.zot();
    zot.push("team/site", "review-4", { pushedAt: ago(60) });
    zot.tag("team/site", "review-4", "review-5", ago(1));
    zot.push("team/site", "review-1", { pushedAt: ago(1) });
    expect((await look()).leaving.map(({ tag }) => tag)).toEqual(["review-4", "review-2"]);
  });

  it("goes past what one answer holds", async () => {
    for (let index = 0; index < 250; index += 1) {
      test.zot().push("team/many", `review-${index}`, { pushedAt: ago(30) });
    }
    expect(await look()).toMatchObject({ versions: 254, leavingTotal: 252 });
  });

  it("says how far it is while the registry takes its time", async () => {
    test.context.docker.execConversation = () => ({ heard: () => {} });
    const { body } = await api<RegistryCleanupPreview>(`${URL}/preview`, "POST", REVIEWS);
    expect(body).toEqual({ status: "reading", read: 0, total: null });
  });

  it("says that the registry does not answer rather than that it is empty", async () => {
    await test.run(`/projects/${PROJECT}/services/${REGISTRY}/stop`);
    const answer = await api(`${URL}/preview`, "POST", REVIEWS);
    expect([answer.status, apiErrorOf(answer).code]).toEqual([503, "registry_unreachable"]);
  });
});

describe("agreeing to it", () => {
  it("deletes what was shown at once, and says what, by which rule and how much it gives back", async () => {
    const { list, action } = await goBy();

    expect(action).toMatchObject({
      status: "succeeded",
      type: "registry.cleanup",
      actorEmail: "admin@example.com",
    });
    expect(action.log).toContain("Deleted team/site:review-1, sent on ");
    expect(action.log).toContain("(rule 1: review-* stays 14 days)");
    expect(action.log).toContain("2 versions deleted.");
    expect(tagsOf()).toEqual(["1.0", "review-3"]);

    const after = await read();
    expect(after).toMatchObject({
      state: "on",
      accepted: { by: "admin@example.com" },
      last: { outcome: "cleaned", versions: 2, freedBytes: list.freedBytes, silent: { count: 0, names: [] } },
    });
    const next = new Date(after.nextAt ?? "");
    expect([next.getUTCHours(), next.getTime() > test.context.deps.now()]).toEqual([3, true]);
    expect((await look()).leavingTotal).toBe(0);
    expect((await activity()).map(({ type }) => type)).toEqual(
      expect.arrayContaining(["registry.cleanup", "registry.cleanup-rules"]),
    );
  });

  it("is agreeing to that list, and to no other", async () => {
    const refusal = async (list: string | null) => {
      const answer = await accept(list);
      return [answer.status, apiErrorOf(answer).code];
    };
    const outdated = [409, "registry_cleanup_outdated"];
    const { id } = await look();
    // Its rules are not saved yet.
    expect(await refusal(id)).toEqual(outdated);
    expect(await refusal("made-up")).toEqual(outdated);
    const longer = { rules: [{ images: "*", tags: "review-*", keep: { type: "days" as const, days: 25 } }] };
    await api(URL, "PUT", longer);
    expect(await refusal(id)).toEqual(outdated);
    await api(URL, "PUT", REVIEWS);
    test.context.advance(2 * HOUR);
    expect(await refusal(id)).toEqual(outdated);
    expect(tagsOf()).toHaveLength(4);
  });

  it("leaves what was sent again or put to use since, and what came to be past since", async () => {
    await api(URL, "PUT", REVIEWS);
    test.zot().push("team/site", "review-4", { pushedAt: ago(13.99) });
    const { id } = await look();
    test.zot().push("team/site", "review-1", { pushedAt: ago(0) });
    await api(`/projects/${PROJECT}/services`, "POST", { type: "app", name: "web" });
    const image = "registry.example.com/team/site:review-2";
    await api(`/projects/${PROJECT}/services/web/source`, "PUT", { type: "image", image });
    test.context.advance(HOUR / 2);

    const { status, log } = await finished((await accept(id)).body.id);
    expect(status).toBe("succeeded");
    expect(log).toContain("2 more were to go, and are left as they are");
    expect(tagsOf()).toEqual(["1.0", "review-1", "review-2", "review-3", "review-4"]);
    expect((await read()).last).toMatchObject({ outcome: "nothing", versions: 0 });
  });

  it("ends as soon as somebody stops it or changes its rules", async () => {
    const { deps } = test.context;
    await api(URL, "PUT", REVIEWS);
    const lines: string[] = [];
    const gone = { versions: new Set<string>(), untagged: new Set<string>() };
    const planned = new Map([["team/site", new Set(["team/site:review-1@sha256:0"])]]);
    const work = deletePlanned(
      deps,
      { log: (line) => lines.push(line), signal: new AbortController().signal },
      TARGET,
      planned,
      gone,
    );
    await expect(work).rejects.toMatchObject({ code: "registry_cleanup_stopped" });
    expect([tagsOf().length, lines, gone.versions.size]).toEqual([4, [], 0]);
  });

  it("holds until the rules change or somebody stops it", async () => {
    await goBy();
    expect((await api<RegistryCleanup>(URL, "PUT", REVIEWS)).body.state).toBe("on");
    const other = { ...REVIEWS, production: ["1.*"] };
    expect((await api<RegistryCleanup>(URL, "PUT", other)).body).toMatchObject({
      state: "waiting",
      accepted: null,
      nextAt: null,
    });

    await goBy(other);
    const stopped = await api<RegistryCleanup>(`${URL}/acceptance`, "DELETE");
    expect(stopped.body).toMatchObject({ state: "waiting", accepted: null, production: ["1.*"] });
    test.zot().push("team/site", "review-5", { pushedAt: ago(40) });
    await night();
    expect(tagsOf()).toContain("review-5");
  });
});

describe("while a clean-up is under way", () => {
  const nameOf = (index: number) => `review-${String(index).padStart(3, "0")}`;
  /** For how long what it saw counts, which is a second in earnest. */
  const lookEvery = (pollMs: number) => Object.assign(test.context.deps.rollout, { pollMs });
  const useIn = (service: string, tag: string) => {
    const { db } = test.context.deps;
    const source = { type: "image" as const, image: `registry.example.com/team/site:${tag}` };
    const { spec } = findService(db, PROJECT, service) ?? {};
    if (spec === undefined) {
      throw new Error("There is no such service");
    }
    const as = { username: null, sealedPassword: null };
    saveServiceSpec(db, PROJECT, service, { ...spec, source: { ...source, ...as } }, new Date());
  };
  const fill = (count: number, made: Parameters<ReturnType<typeof test.zot>["push"]>[2] | object = {}) => {
    test.zot().images.clear();
    for (let index = 0; index < count; index += 1) {
      test.zot().push("team/site", nameOf(index), { ...made, pushedAt: ago(100 - index / 10) });
    }
  };

  beforeEach(() => {
    lookEvery(0);
  });

  /** Cleans up `count` versions, with something that happens as soon as the first deletion is through. */
  async function cleanUpWhile(count: number, happen: () => void, made = {}) {
    const zot = test.zot();
    fill(count, made);
    const answer = zot.answer.bind(zot);
    zot.answer = (request: ZotRequest) => {
      const given = answer(request);
      if (request.method === "DELETE") {
        zot.answer = answer;
        happen();
      }
      return given;
    };
    const { list, action } = await goBy();
    expect([list.leavingTotal, action.status], action.log).toEqual([count, "succeeded"]);
    return action.log;
  }

  it("leaves a version that is sent again before its turn", async () => {
    let sent = "";
    const log = await cleanUpWhile(60, () => {
      sent = test.zot().push("team/site", nameOf(59), { pushedAt: ago(0) }).digest;
    });
    expect(test.zot().images.get("team/site")).toEqual([
      expect.objectContaining({ tag: nameOf(59), digest: sent }),
    ]);
    expect(test.zot().contentsOf("team/site").manifests.has(sent)).toBe(true);
    expect(log).toContain("59 versions deleted.");
    expect(log).toContain("1 more were to go, and are left as they are");
  });

  it("leaves a version that a service comes to use before its turn", async () => {
    await api(`/projects/${PROJECT}/services`, "POST", { type: "app", name: "web" });
    const log = await cleanUpWhile(60, () => useIn("web", nameOf(58)));
    expect(tagsOf()).toEqual([nameOf(58)]);
    expect(log).toContain("1 more were to go, and are left as they are");
  });

  it("leaves it whole when it was to go right after, along with others", async () => {
    await api(`/projects/${PROJECT}/services`, "POST", { type: "app", name: "web" });
    const { manifests } = test.zot().contentsOf("team/site");
    const others = manifests.size;
    const made = { arch: ["amd64", "arm64"], attested: true };
    const log = await cleanUpWhile(50, () => useIn("web", nameOf(48)), made);
    expect(tagsOf()).toEqual([nameOf(48)]);
    // The list, an image for each processor, and what says how they were built.
    expect(manifests.size).toBe(others + 4);
    expect(log).toContain("49 versions deleted.");
    expect(log).toContain("1 more were to go, and are left as they are");
  });

  it("never says that a version is gone whose tag was sent again right before", async () => {
    const log = await cleanUpWhile(30, () => test.zot().push("team/site", nameOf(5), { pushedAt: ago(0) }));
    expect(tagsOf()).toEqual([nameOf(5)]);
    expect(log).not.toContain(`Deleted team/site:${nameOf(5)}`);
    expect(log).toContain("29 versions deleted.");
    expect(log).toContain("1 more were to go, and are left as they are");
  });

  it("says all that is gone after an answer that nobody expects", async () => {
    const zot = test.zot();
    fill(30);
    const answer = zot.answer.bind(zot);
    let deletions = 0;
    zot.answer = (request: ZotRequest) => {
      deletions += request.method === "DELETE" ? 1 : 0;
      return request.method === "DELETE" && deletions === 13 ? { status: 500 } : answer(request);
    };
    const { action } = await goBy();
    expect(action.status, action.log).toBe("succeeded");
    expect(tagsOf()).toEqual([]);
    expect(action.log.match(/Deleted team\/site:/g)).toHaveLength(30);
    expect((await read()).last).toMatchObject({ outcome: "cleaned", versions: 30 });
  });

  it("says all that was gone when the registry fell silent", async () => {
    const zot = test.zot();
    const { docker } = test.context;
    const { execConversation } = docker;
    fill(30);
    const answer = zot.answer.bind(zot);
    let deletions = 0;
    zot.answer = (request: ZotRequest) => {
      deletions += request.method === "DELETE" ? 1 : 0;
      return answer(request);
    };
    docker.execConversation = (options) => {
      const talk = execConversation?.(options);
      return (
        talk && {
          heard: (piece, to) => (deletions === 13 ? to.end(1, "nc: timed out\n") : talk.heard(piece, to)),
        }
      );
    };
    const { action } = await goBy();
    expect(action.status).toBe("failed");
    expect(action.log.match(/Deleted team\/site:/g)).toHaveLength(13);
    expect((await read()).last).toMatchObject({ outcome: "failed", versions: 13 });
    expect(tagsOf()).toHaveLength(17);
  });

  it("reads all the tags of an image a few times in all, however many versions leave", async () => {
    const zot = test.zot();
    const { docker } = test.context;
    const { execConversation } = docker;
    fill(200, { arch: ["amd64"], attested: true });
    lookEvery(60_000);
    const answer = zot.answer.bind(zot);
    let [readings, conversations, deletions] = [0, 0, 0];
    zot.answer = (request: ZotRequest) => {
      deletions += request.method === "DELETE" ? 1 : 0;
      readings += deletions > 0 && request.path.endsWith("/tags/list") ? 1 : 0;
      return answer(request);
    };
    docker.execConversation = (options) => {
      conversations += deletions > 0 ? 1 : 0;
      return execConversation?.(options);
    };
    const { action } = await goBy();
    expect(action.status, action.log).toBe("succeeded");
    expect(tagsOf()).toEqual([]);
    expect(deletions).toBe(600);
    expect(readings).toBeLessThan(10);
    expect(conversations).toBeLessThan(50);
  });

  it("deletes no more than a few once somebody stops it", async () => {
    const zot = test.zot();
    for (let index = 0; index < 60; index += 1) {
      zot.push("team/many", nameOf(index), { pushedAt: ago(100) });
    }
    await api(URL, "PUT", REVIEWS);
    const { id } = await look();
    const answer = zot.answer.bind(zot);
    zot.answer = (request: ZotRequest) => {
      if (request.method === "DELETE" && request.path.includes("team/many")) {
        zot.answer = answer;
        changeCleanup(test.context.deps, TARGET, (cleanup) => ({ ...cleanup, accepted: null }));
      }
      return answer(request);
    };
    expect((await finished((await accept(id)).body.id)).status).toBe("failed");
    expect(tagsOf("team/many")).toHaveLength(40);
    expect((await read()).last).toMatchObject({ outcome: "failed" });
  });

  it("leaves what is given another name before its turn", async () => {
    const zot = test.zot();
    let digest = "";
    const log = await cleanUpWhile(30, () => {
      digest = zot.images.get("team/site")?.find(({ tag }) => tag === nameOf(29))?.digest ?? "";
      zot.tag("team/site", nameOf(29), "v2.3", ago(0));
    });
    // Its former name was to go, and goes.
    expect(zot.images.get("team/site")).toEqual([expect.objectContaining({ tag: "v2.3", digest })]);
    expect(zot.contentsOf("team/site").manifests.has(digest)).toBe(true);
    expect(log).toContain("30 versions deleted.");
  });
});

describe("what is used", () => {
  it("stays: what a service is set to, runs, or kept to go back to, and what its stack names", async () => {
    const { db } = test.context.deps;
    const zot = test.zot();
    for (const [index, name] of ["set", "kept", "digest", "stack", "variable", "running", "idle"].entries()) {
      zot.push("team/site", `review-${name}`, { pushedAt: ago(40 + index) });
    }
    const digestOf = (tag: string) => zot.images.get("team/site")?.find((one) => one.tag === tag)?.digest;
    const address = "registry.example.com/team/site";
    await api(`/projects/${PROJECT}/services`, "POST", { type: "app", name: "web" });
    const image = `${address}:review-set`;
    await api(`/projects/${PROJECT}/services/web/source`, "PUT", { type: "image", image });
    const release = {
      serviceId: findService(db, PROJECT, "web")?.id ?? "",
      imageId: "sha256:local",
      sizeBytes: null,
      requestedRef: null,
      builtCommit: null,
      ociRevision: null,
      rollbackOf: null,
      actorEmail: null,
      actionId: null,
      snapshot: "",
      createdAt: new Date(),
    };
    insertReleaseRow(db, { ...release, number: 1, image: `${address}:review-kept`, digest: null });
    // Its tag names another version by now.
    const digest = `${address}@${digestOf("review-digest")}`;
    insertReleaseRow(db, { ...release, number: 2, image: `${address}:moved`, digest });
    await api(`/projects/${PROJECT}/compose`, "POST", { name: "stack" });
    await api(`/projects/${PROJECT}/services/stack/environment`, "PUT", {
      env: "IMAGE=team/site:review-variable\n",
    });
    const content = `services:\n  web:\n    image: ${address}:review-stack\n  job:\n    image: registry.example.com/\${IMAGE}\n`;
    await api(`/projects/${PROJECT}/services/stack/compose/source`, "PUT", { type: "inline", content });

    const { kept, leaving } = await look();
    expect(kept.map(({ tag, keptFor }) => [tag, keptFor]).sort()).toEqual([
      ["review-digest", "used"],
      ["review-kept", "used"],
      ["review-set", "used"],
      ["review-stack", "used"],
      ["review-variable", "used"],
    ]);
    expect(leaving.map(({ tag }) => tag).sort()).toEqual([
      "review-1",
      "review-2",
      "review-idle",
      "review-running",
    ]);
  });

  it("can't be told when Docker does not answer, so nobody is shown a list", async () => {
    const talk = hushStacks();
    expect((await api(`${URL}/preview`, "POST", REVIEWS)).status).toBeGreaterThanOrEqual(500);
    talk();
    expect((await look()).leavingTotal).toBe(2);
  });
});

describe("the nights", () => {
  it("take away what is past by then, once, in the panel's own name", async () => {
    await goBy();
    test.zot().push("team/site", "review-6", { pushedAt: ago(13.9) });
    expect((await night()).last).toMatchObject({ outcome: "cleaned", versions: 1 });
    expect(tagsOf()).toEqual(["1.0", "review-3"]);
    const [last] = (await activity()).filter(({ type }) => type === "registry.cleanup");
    expect(last).toMatchObject({ actorEmail: null, origin: "system" });

    test.zot().push("team/site", "review-7", { pushedAt: ago(40) });
    await schedule.tick();
    expect(tagsOf()).toContain("review-7");
  });

  it("leave no action behind when there is nothing to take away", async () => {
    await goBy();
    expect((await night()).last).toMatchObject({ outcome: "nothing", versions: 0 });
    expect((await activity()).filter(({ type }) => type === "registry.cleanup")).toHaveLength(1);
  });

  it("stop before far more than usual, tell of it, and wait for somebody to agree", async () => {
    await goBy();
    for (let index = 0; index < 60; index += 1) {
      test.zot().push("team/old", `review-${index}`, { pushedAt: ago(40) });
    }
    const stopped = await night();
    expect(stopped).toMatchObject({
      state: "stopped",
      nextAt: null,
      last: { outcome: "stopped", versions: 60 },
    });
    expect(tagsOf("team/old")).toHaveLength(60);
    expect((await readHealth(test.context.deps)).stalledCleanups).toEqual([
      { projectName: PROJECT, name: REGISTRY, reason: "unusual", count: 60 },
    ]);

    await night();
    expect(tagsOf("team/old")).toHaveLength(60);
    await finished((await accept((await look()).id)).body.id);
    expect(tagsOf("team/old")).toEqual([]);
    expect(await read()).toMatchObject({ state: "on", last: { outcome: "cleaned", versions: 60 } });
    expect((await readHealth(test.context.deps)).stalledCleanups).toEqual([]);
  });

  it("are skipped while the registry says nothing, and tell of it on the third", async () => {
    await goBy();
    const { docker } = test.context;
    const { execConversation } = docker;
    docker.execConversation = () => ({ heard: (_piece, { end }) => end(1, "nc: timed out\n") });
    const stalled = async () => (await readHealth(test.context.deps)).stalledCleanups;

    expect(await night()).toMatchObject({ skippedDays: 1, last: { outcome: "skipped" }, state: "on" });
    await night();
    expect(await stalled()).toEqual([]);
    await night();
    expect(await stalled()).toEqual([{ projectName: PROJECT, name: REGISTRY, reason: "skipped", count: 3 }]);

    docker.execConversation = execConversation;
    test.zot().push("team/site", "review-8", { pushedAt: ago(40) });
    expect(await night()).toMatchObject({ skippedDays: 0, last: { outcome: "cleaned", versions: 1 } });
    expect(await stalled()).toEqual([]);
  });

  it("leave alone what a service of this server can't be asked about", async () => {
    await goBy();
    test.zot().push("team/site", "review-9", { pushedAt: ago(40) });
    const talk = hushStacks();
    // Asked three times, half an hour apart, before the day is given up on.
    expect((await night()).last).toMatchObject({ outcome: "cleaned" });
    for (const _ of [1, 2]) {
      test.context.advance(HOUR / 2);
      await schedule.tick();
    }
    expect((await read()).last).toMatchObject({ outcome: "skipped", silent: { count: 1, names: [] } });
    expect(tagsOf()).toContain("review-9");

    talk();
    expect((await night()).last).toMatchObject({ outcome: "cleaned", versions: 1 });
  });

  it("count one that failed for another reason as well", async () => {
    await goBy();
    const zot = test.zot();
    const answer = zot.answer.bind(zot);
    // It answers, with something the panel can't read.
    zot.answer = (request) =>
      request.path.includes("search") ? { status: 200, body: "{}" } : answer(request);
    expect(await night()).toMatchObject({ state: "on", skippedDays: 1 });
    zot.answer = answer;
    expect(await night()).toMatchObject({ skippedDays: 0, last: { outcome: "nothing" } });
  });

  it("note what was deleted before a registry fell silent", async () => {
    await api(URL, "PUT", REVIEWS);
    test.zot().push("team/two", "review-1", { pushedAt: ago(40) });
    const { id } = await look();
    const zot = test.zot();
    const answer = zot.answer.bind(zot);
    let deletions = 0;
    zot.answer = (request) => {
      deletions += request.method === "DELETE" ? 1 : 0;
      return deletions > 2 ? { status: 500 } : answer(request);
    };
    const ended = await finished((await accept(id)).body.id);
    expect(ended.status).toBe("failed");
    expect((await read()).last).toMatchObject({ outcome: "failed" });
    zot.answer = answer;
    expect(tagsOf().length + tagsOf("team/two").length).toBe(3);
  });
});

describe("who decides", () => {
  const asMember = async (role: "viewer" | "operator" | "maintainer") => {
    const cookie = await signInMember(test.context.app, test.cookie, `${role}@example.com`, [
      { project: PROJECT, role },
    ]);
    return async (method: string, path = "", body?: unknown) =>
      (await call(test.context.app, `/api/v1${URL}${path}`, { method, body, cookie, origin: TEST_ORIGIN }))
        .status;
  };

  it("is a maintainer of the project, and everybody in it can see", async () => {
    for (const role of ["viewer", "operator"] as const) {
      const ask = await asMember(role);
      expect([await ask("GET"), await ask("GET", "/tags")]).toEqual([200, 200]);
      expect([
        await ask("PUT", "", REVIEWS),
        await ask("POST", "/preview", REVIEWS),
        await ask("POST", "/acceptance", { list: "x" }),
        await ask("DELETE", "/acceptance"),
      ]).toEqual([403, 403, 403, 403]);
    }
    const ask = await asMember("maintainer");
    expect([
      await ask("PUT", "", REVIEWS),
      await ask("POST", "/preview", REVIEWS),
      await ask("POST", "/acceptance", { list: "x" }),
      await ask("DELETE", "/acceptance"),
    ]).toEqual([200, 200, 409, 200]);
  });

  it("is somebody signed in, never a key, which can only look", async () => {
    await api(URL, "PUT", REVIEWS);
    const { id } = await look();
    const key = await api<CreatedApiKey>("/me/api-keys", "POST", { name: "program", level: "write" });
    const withKey = async (method: string, path = "", body?: unknown) => {
      const headers = { authorization: `Bearer ${key.body.token}` };
      return (await call(test.context.app, `/api/v1${URL}${path}`, { method, body, headers })).status;
    };
    expect([await withKey("GET"), await withKey("POST", "/preview", REVIEWS)]).toEqual([200, 200]);
    expect([
      await withKey("PUT", "", { rules: [] }),
      await withKey("POST", "/acceptance", { list: id }),
      await withKey("DELETE", "/acceptance"),
    ]).toEqual([403, 403, 403]);
    expect(tagsOf()).toHaveLength(4);
  });
});

describe("the rules of a registry", () => {
  it("are nothing it has to be deployed again for", async () => {
    await goBy();
    const detail = await api<ServiceDetail>(`/projects/${PROJECT}/services/${REGISTRY}`);
    expect(detail.body.pendingChanges).toBe(false);
  });
});

describe("the room of what has left", () => {
  it("comes back, all but what another version is made of", async () => {
    await goBy();
    const zot = test.zot();
    zot.collect();
    const { manifests, files } = zot.contentsOf("team/site");
    // Those of 1.0 and review-3, each with its settings, the base they share and a layer of its own.
    expect([manifests.size, files.size]).toEqual([2, 5]);
  });
});

describe("what no tag names any more", () => {
  const IMAGE = "team/site";
  const AT_ONCE: RegistryCleanupRequest = { rules: [], untaggedDays: 0 };
  let folder: string;
  const manifests = () => test.zot().contentsOf(IMAGE).manifests;
  /** Sends `dev` again, and returns what it names now. */
  const send = (days: number, more: Partial<Parameters<ReturnType<typeof test.zot>["push"]>[2]> = {}) =>
    test.zot().push(IMAGE, "dev", { pushedAt: ago(days), ...more }).digest;

  beforeEach(async () => {
    const { deps } = test.context;
    folder = (await findImages(deps, requireRegistry(deps, TARGET)))?.path ?? "";
    test.zot().keepOn(folder);
  });

  it("stays for good unless somebody chose otherwise, and is told of", async () => {
    const old = send(9, { layers: { base: 5000, old: 700 } });
    send(8, { layers: { base: 5000, new: 800 } });
    const { untagged } = await look();
    expect(untagged).toMatchObject({ leaving: [], leavingTotal: 0, staying: 1 });
    // Its layer and its settings. The base is still in use.
    expect(untagged.bytes).toBeGreaterThan(700);
    expect(untagged.bytes).toBeLessThan(1000);
    await goBy();
    expect(manifests().has(old)).toBe(true);
    expect((await read()).untaggedDays).toBeNull();
  });

  it("leaves once it has had none for as long as somebody chose, with all that it held", async () => {
    const others = [...manifests().keys()];
    send(9, { arch: ["amd64", "arm64"], attested: true });
    const dev = send(8);
    const { list, action } = await goBy({ rules: [], untaggedDays: 2 });
    expect([list.leavingTotal, list.untagged.leavingTotal, list.untagged.staying]).toEqual([0, 0, 1]);
    expect(action.status).toBe("succeeded");
    const { state, last } = await night();
    expect([state, last?.outcome]).toEqual(["on", "nothing"]);
    expect(manifests().size).toBe(others.length + 5);

    await night();
    await night();
    expect([...manifests().keys()].sort()).toEqual([...others, dev].sort());
    const done = (await activity()).find(({ type }) => type === "registry.cleanup");
    const { log } = await finished(done?.id ?? "");
    expect(log).toMatch(/Deleted team\/site@sha256:[0-9a-f]{12}, without a tag since 20/);
    expect(log).toContain("0 versions deleted, and 1 without a tag.");
  });

  it("waits a day after it was sent, for its tag may be on its way", async () => {
    const [old, late] = [send(2), send(0.5)];
    send(0);
    const { list } = await goBy(AT_ONCE);
    expect(list.untagged.leaving.map(({ digest }) => digest)).toEqual([old]);
    expect(list.untagged.staying).toBe(1);
    expect([manifests().has(old), manifests().has(late)]).toEqual([false, true]);
    expect((await read()).last).toMatchObject({ outcome: "cleaned", versions: 0, untagged: 1 });
  });

  it("is none of what a service asks for by its digest, a list holds, or is about an image that stays", async () => {
    const { db } = test.context.deps;
    const zot = test.zot();
    const used = send(9);
    send(8);
    zot.push(IMAGE, "both", { pushedAt: ago(7), arch: ["amd64", "arm64"], attested: true });
    const about = zot.images.get(IMAGE)?.find(({ tag }) => tag === "1.0")?.digest;
    const type = "application/vnd.oci.image.manifest.v1+json";
    const subject = { mediaType: type, digest: about, size: 1 };
    zot.put(IMAGE, null, { type, text: JSON.stringify({ schemaVersion: 2, layers: [], subject }) }, ago(6));
    await api(`/projects/${PROJECT}/services`, "POST", { type: "app", name: "web" });
    insertReleaseRow(db, {
      serviceId: findService(db, PROJECT, "web")?.id ?? "",
      imageId: "sha256:local",
      sizeBytes: null,
      requestedRef: null,
      builtCommit: null,
      ociRevision: null,
      rollbackOf: null,
      actorEmail: null,
      actionId: null,
      snapshot: "",
      createdAt: new Date(),
      number: 1,
      image: `registry.example.com/${IMAGE}:dev`,
      digest: `registry.example.com/${IMAGE}@${used}`,
    });
    expect((await look(AT_ONCE)).untagged).toMatchObject({ leavingTotal: 0, staying: 1 });
  });

  it("is seen for the first time once, whatever happens to the panel", async () => {
    send(9);
    send(8);
    const sinceNow = async () => (await look(AT_ONCE)).untagged.leaving[0]?.since ?? "";
    const first = await sinceNow();
    const place = join(folder, ".opsifier-untagged.json");
    expect(statSync(place).mode & 0o777).toBe(0o600);
    expect(Object.values((JSON.parse(readFileSync(place, "utf8")) as { since: object }).since)).toEqual([
      first,
    ]);
    test.context.advance(5 * 60_000);
    expect(await sinceNow()).toBe(first);
    rmSync(place);
    test.context.advance(5 * 60_000);
    expect((await sinceNow()) > first).toBe(true);
  });

  it("is left alone in an image where what a list holds can't be read", async () => {
    send(9);
    send(8, { arch: ["amd64", "arm64"] });
    const list =
      test
        .zot()
        .images.get(IMAGE)
        ?.find(({ tag }) => tag === "dev")?.digest ?? "";
    writeFileSync(join(folder, IMAGE, "blobs", ...list.split(":")), "{");
    expect((await look(AT_ONCE)).untagged).toMatchObject({ leavingTotal: 0, staying: 0 });
  });

  it("stops the clean-up when far more of it leaves than usual, but not what somebody has seen", async () => {
    const pile = () => {
      for (let sent = 0; sent <= 60; sent += 1) {
        send(5 - sent / 100);
      }
    };
    pile();
    await goBy({ rules: [], untaggedDays: 1 });
    for (let nights = 0; nights < 3; nights += 1) {
      expect((await night()).state).toBe("on");
    }
    expect(manifests().size).toBe(5);

    pile();
    let after = await night();
    for (let nights = 0; nights < 3 && after.state === "on"; nights += 1) {
      after = await night();
    }
    expect(after).toMatchObject({ state: "stopped", last: { outcome: "stopped", versions: 0 } });
    expect(after.last?.untagged).toBeGreaterThan(50);
    expect(manifests().size).toBeGreaterThan(60);
  });
});
