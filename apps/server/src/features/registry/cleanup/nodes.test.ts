import type {
  ActionDetail,
  ActionEntry,
  ManagedNode,
  RegistryCleanup,
  RegistryCleanupList,
  RegistryCleanupRequest,
  RegistryOverview,
  ServiceDetail,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  apiErrorOf,
  authPost,
  call,
  setupAdmin,
  TEST_EMAIL,
  TEST_PASSWORD,
  type TestContext,
} from "../../../testing/harness";
import {
  as,
  joinNode,
  type SimulatedSsh,
  startPanel,
  type TestEngine,
  until,
  waitForNode,
} from "../../../testing/nodes";
import { findService } from "../../services/repo";
import { simulatedZotOf } from "../fake";
import { CleanupSchedule } from "./schedule";
import { DAY } from "./testing";

const URL = "/projects/shop/services/images/registry";
const ADDRESS = "images.example.com/team/site";
const REVIEWS: RegistryCleanupRequest = {
  rules: [{ images: "*", tags: "review-*", keep: { type: "days", days: 14 } }],
};

let panel: { context: TestContext; ssh: SimulatedSsh };
let admin: string;
let front: TestEngine;
let back: TestEngine;

const send = <T>(method: string, path: string, body?: unknown) =>
  call<T>(panel.context.app, `/api/v1${path}`, {
    ...as(admin),
    method,
    ...(body === undefined ? {} : { body }),
  });
const zot = () => {
  const { deps } = front.context;
  return simulatedZotOf(deps, findService(deps.db, "shop", "images")?.id ?? "");
};
const tags = () => (zot().images.get("team/site") ?? []).map(({ tag }) => tag).sort();
const read = async () => (await send<RegistryCleanup>("GET", `${URL}/cleanup`)).body;

async function look(): Promise<RegistryCleanupList> {
  const { status, body } = await send<RegistryCleanupList>("POST", `${URL}/cleanup/preview`, REVIEWS);
  expect([status, body.status], JSON.stringify(body)).toEqual([200, "ready"]);
  return body;
}

/** A service of one of the servers, set to run a version. */
async function use(name: string, tag: string, node?: string) {
  await send("POST", "/projects/shop/services", { name, ...(node === undefined ? {} : { node }) });
  const saved = await send("PUT", `/projects/shop/services/${name}/source`, { image: `${ADDRESS}:${tag}` });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
}

async function goByRules() {
  await send("PUT", `${URL}/cleanup`, REVIEWS);
  const { id } = await look();
  const accepted = await send<ActionEntry>("POST", `${URL}/cleanup/acceptance`, { list: id });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
  await until(
    async () => (await send<ActionDetail>("GET", `/actions/${accepted.body.id}`)).body.status,
    (status) => status === "succeeded",
  );
}

beforeEach(async () => {
  panel = await startPanel();
  admin = await setupAdmin(panel.context.app);
  front = await joinNode(panel, admin, "front", "203.0.113.7");
  back = await joinNode(panel, admin, "back", "203.0.113.8");
  await send("POST", "/projects", { name: "shop" });
  const created = await send<ServiceDetail>("POST", "/projects/shop/registries", {
    name: "images",
    node: "front",
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  await until(
    async () => (await send<RegistryOverview>("GET", URL)).body.state,
    (state) => state === "answering",
  );
  const sent = (days: number) => ({
    pushedAt: new Date(panel.context.deps.now() - days * DAY).toISOString(),
  });
  for (const name of ["here", "front", "back", "nobody"]) {
    zot().push("team/site", `review-${name}`, sent(30));
  }
  zot().push("team/site", "review-new", sent(1));
});

afterEach(async () => {
  await Promise.all([front.close(), back.close()]);
  await panel.context.close();
});

describe("the clean-up of a registry on a node", () => {
  it("leaves what the services of any server use", async () => {
    await use("one", "review-here");
    await use("two", "review-front", "front");
    await use("three", "review-back", "back");

    const { kept, leaving, silent } = await look();
    expect(silent).toEqual({ count: 0, names: [] });
    expect(kept.map(({ tag, keptFor }) => [tag, keptFor]).sort()).toEqual([
      ["review-back", "used"],
      ["review-front", "used"],
      ["review-here", "used"],
    ]);
    expect(leaving.map(({ tag }) => tag)).toEqual(["review-nobody"]);

    await goByRules();
    expect(tags()).toEqual(["review-back", "review-front", "review-here", "review-new"]);
    expect(await read()).toMatchObject({
      state: "on",
      accepted: { by: TEST_EMAIL },
      last: { outcome: "cleaned", versions: 1 },
    });
  });

  it("takes nothing away while another server does not say what it uses", async () => {
    await send("PUT", `${URL}/cleanup`, REVIEWS);
    const { id } = await look();
    await back.stop();
    await waitForNode(panel.context, admin, "back", "unreachable" satisfies ManagedNode["status"]);
    // What was gathered a moment ago is asked for again.
    panel.context.advance(2 * 60_000);

    const list = await look();
    expect(list).toMatchObject({ id: null, silent: { count: 1, names: ["back"] }, leavingTotal: 4 });
    const refused = await send("POST", `${URL}/cleanup/acceptance`, { list: id });
    expect([refused.status, apiErrorOf(refused).code]).toEqual([409, "registry_cleanup_outdated"]);
    expect(tags()).toHaveLength(5);
  });

  it("deletes what a tag named along with it, once every server has said what it uses", async () => {
    const left = () => [tags().length, zot().contentsOf("team/site").manifests.size];
    const remove = (tag: string) => send("DELETE", `${URL}/tags`, { image: "team/site", tag, confirm: tag });
    expect((await remove("review-here")).status).toBe(200);
    expect(left()).toEqual([4, 4]);
    await back.stop();
    await waitForNode(panel.context, admin, "back", "unreachable" satisfies ManagedNode["status"]);
    panel.context.advance(2 * 60_000);
    expect((await remove("review-front")).status).toBe(200);
    expect(left()).toEqual([3, 4]);
  });

  it("goes by what the others use at that moment, as its panel tells it all the while", async () => {
    const schedule = new CleanupSchedule(panel.context.deps);
    // What it saw counts for a second in earnest: here, it looks again before every few deletions.
    Object.assign(front.context.deps.rollout, { pollMs: 0 });
    await use("three", "review-new", "back");
    const many = (index: number) => `review-${String(index).padStart(2, "0")}`;
    for (let index = 0; index < 60; index += 1) {
      const pushedAt = new Date(panel.context.deps.now() - (90 - index / 10) * DAY).toISOString();
      zot().push("team/many", many(index), { pushedAt });
    }
    const registry = zot();
    /** Lets half a minute go by when the first of an image's versions is deleted, after something happens. */
    const pause = (image: string, happen: () => Promise<unknown>) => {
      const answer = registry.answer.bind(registry);
      let done = Promise.resolve<unknown>(undefined);
      registry.answer = (request) => {
        if (request.method === "DELETE" && request.path.includes(image)) {
          registry.answer = answer;
          front.context.advance(31_000);
          panel.context.advance(31_000);
          done = happen();
        }
        return answer(request);
      };
      return () => done;
    };
    const cleanUp = async () => {
      await send("PUT", `${URL}/cleanup`, REVIEWS);
      const accepted = await send<ActionEntry>("POST", `${URL}/cleanup/acceptance`, {
        list: (await look()).id,
      });
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
      return until(
        async () => (await send<ActionDetail>("GET", `/actions/${accepted.body.id}`)).body,
        ({ status }) => status === "succeeded" || status === "failed",
      );
    };

    const happened = pause("team/many", async () => {
      const image = `images.example.com/team/many:${many(59)}`;
      await send("PUT", "/projects/shop/services/three/source", { image });
      await schedule.tellBusy();
    });
    expect((await cleanUp()).status).toBe("succeeded");
    await happened();
    expect((registry.images.get("team/many") ?? []).map(({ tag }) => tag)).toEqual([many(59)]);

    for (let index = 0; index < 60; index += 1) {
      const pushedAt = new Date(panel.context.deps.now() - 50 * DAY).toISOString();
      registry.push("team/more", many(index), { pushedAt });
    }
    pause("team/more", async () => {});
    const { status, error } = await cleanUp();
    expect([status, error]).toEqual([
      "failed",
      expect.stringContaining("does not say any more which images"),
    ]);
    expect(registry.images.get("team/more")).toHaveLength(40);
  });

  it("is ordered by the panel at night, and skipped when a server stays silent", async () => {
    await goByRules();
    const schedule = new CleanupSchedule(panel.context.deps);
    const advance = async (ms: number) => {
      for (const { context } of [panel, front, back]) {
        context.advance(ms);
      }
      const { cookie } = await authPost(panel.context.app, "login", {
        email: TEST_EMAIL,
        password: TEST_PASSWORD,
      });
      admin = cookie ?? "";
      await waitForNode(panel.context, admin, "front", "connected");
    };
    const now = panel.context.deps.now();
    await advance(DAY - (now % DAY) + 4 * 3_600_000);
    await waitForNode(panel.context, admin, "back", "connected");
    zot().push("team/site", "review-old", { pushedAt: new Date(now - 30 * DAY).toISOString() });
    await use("late", "review-old");
    zot().push("team/site", "review-older", { pushedAt: new Date(now - 40 * DAY).toISOString() });
    await schedule.tick();
    await until(
      () => tags(),
      (left) => !left.includes("review-older"),
    );
    expect(tags()).toEqual(["review-new", "review-old"]);

    zot().push("team/site", "review-older", { pushedAt: new Date(now - 40 * DAY).toISOString() });
    await advance(DAY);
    await back.stop();
    await waitForNode(panel.context, admin, "back", "unreachable");
    for (let time = 0; time < 3; time += 1) {
      expect((await read()).skippedDays).toBe(0);
      await schedule.tick();
      await advance(3_600_000);
    }
    expect(await read()).toMatchObject({
      state: "on",
      skippedDays: 1,
      last: { outcome: "skipped", silent: { count: 1, names: ["back"] } },
    });
    expect(tags()).toContain("review-older");
  });
});
