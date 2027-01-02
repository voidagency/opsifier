import type {
  ActionDetail,
  ActionEntry,
  CreatedApiKey,
  OutsideHandover,
  OutsideHandoverList,
  OutsideHandoverTable,
  OutsideSite,
  SaveOutsideHandoverRequest,
} from "@opsifier/contract";
import { defaultNotificationEvents, MAX_OUTSIDE_HANDOVERS } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  apiErrorOf,
  authPost,
  call,
  createTestContext,
  setupAdmin,
  TEST_EMAIL,
  TEST_ORIGIN,
  TEST_PASSWORD,
  type TestContext,
} from "../../testing/harness";
import { insertChannel, listDeliveries } from "../notifications/repo";
import { outsideDeliveriesOf } from "../outside-deliveries/service";
import { outsideSitesOf } from "../outside-sites/service";
import { HOST, StandIn } from "../outside-sites/testing";
import { outsideHandoversOf } from "./service";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let context: TestContext;
let cookie: string;
let signedInAt: number;
let shop: StandIn;
let site: OutsideSite;

/** The session of whoever is signed in, which the months that go by in these tests would end. */
async function session(): Promise<{ cookie: string; origin: string }> {
  if (context.deps.now() - signedInAt > 6 * HOUR) {
    const fresh = await authPost(context.app, "login", { email: TEST_EMAIL, password: TEST_PASSWORD });
    cookie = fresh.cookie ?? cookie;
    signedInAt = context.deps.now();
  }
  return { cookie, origin: TEST_ORIGIN };
}

const api = async <T>(method: string, path: string, body?: unknown, as?: object) =>
  call<T>(context.app, `/api/v1/${path}`, { method, body, ...(as ?? (await session())) });

const version = (changes: Partial<SaveOutsideHandoverRequest> = {}): SaveOutsideHandoverRequest => ({
  version: "1.2",
  brings: "A banner that asks before any cookie.",
  steps: [{ text: "Deploy the new image.", commands: "docker compose up -d" }],
  checks: [{ gesture: "Open the site", expected: "The banner" }],
  back: "Put the image before it back.",
  signs: [{ kind: "page", path: "/", contains: ["Manage cookies"] }],
  ...changes,
});

const HANDOVERS = () => `outside-sites/${site.id}/handovers`;

async function write(changes: Partial<SaveOutsideHandoverRequest> = {}): Promise<OutsideHandover> {
  const { status, body } = await api<OutsideHandover>("POST", HANDOVERS(), version(changes));
  expect(status).toBe(201);
  return body;
}

async function give(changes: Partial<SaveOutsideHandoverRequest> = {}): Promise<OutsideHandover> {
  const { id } = await write(changes);
  context.advance(1000);
  const { status, body } = await api<OutsideHandover>("POST", `${HANDOVERS()}/${id}/handed`, {});
  expect(status).toBe(200);
  return body;
}

async function over(id: string): Promise<ActionDetail> {
  for (let attempt = 0; attempt < 1500; attempt += 1) {
    const { body } = await api<ActionDetail>("GET", `actions/${id}`);
    if (!["queued", "running"].includes(body.status)) {
      return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("It never ended.");
}

async function look(only: string | null = site.id): Promise<string[]> {
  const { status, body } = await api<ActionEntry>("POST", "outside-handovers/look", { site: only });
  expect(status).toBe(202);
  expect((await over(body.id)).status).toBe("succeeded");
  return standings();
}

const table = async () => (await api<OutsideHandoverTable>("GET", "outside-handovers")).body;
const standings = async () =>
  (await api<OutsideHandoverList>("GET", HANDOVERS())).body.handovers.map(
    ({ version: name, seen }) => `${name} ${seen?.standing ?? "-"}`,
  );

/** Lets the month's own look begin if it is due, and waits for its end. */
async function turn(ms: number): Promise<void> {
  context.advance(ms);
  outsideHandoversOf(context.deps).tick();
  const action = outsideHandoversOf(context.deps).looking();
  if (action !== null) {
    await over(action);
  }
}

const told = () => listDeliveries(context.deps.db).map(({ title, body }) => `${title}\n${body}`);

beforeEach(async () => {
  context = await createTestContext();
  cookie = await setupAdmin(context.app);
  signedInAt = context.deps.now();
  shop = new StandIn();
  Object.assign(outsideSitesOf(context.deps), { reach: shop, pace: { pauseMs: 0, againMs: 0 } });
  outsideHandoversOf(context.deps).bootGraceMs = 0;
  site = (
    await api<OutsideSite>("POST", "outside-sites", {
      host: HOST,
      name: "Shop",
      expectations: [{ kind: "page", path: "/" }],
    })
  ).body;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await context.close();
});

describe("what was handed over", () => {
  it("is written, given by a person, and then stays as they have it", async () => {
    const written = await write();
    expect(written).toMatchObject({
      version: "1.2",
      handedAt: null,
      seen: null,
      late: false,
      changedBy: TEST_EMAIL,
    });
    const path = `${HANDOVERS()}/${written.id}`;
    expect((await api<OutsideHandover>("PUT", path, version({ back: "Another way." }))).body.back).toBe(
      "Another way.",
    );

    const given = await api<OutsideHandover>("POST", `${path}/handed`, {});
    expect(given.body).toMatchObject({ handedBy: TEST_EMAIL });
    const refused = await api("PUT", path, version({ back: "A third way." }));
    expect([refused.status, apiErrorOf(refused).code]).toEqual([409, "outside_handover_given"]);

    const signs = [{ kind: "closed" as const, path: "/old" }];
    const changed = await api<OutsideHandover>("PUT", path, version({ back: "Another way.", signs }));
    expect([changed.status, changed.body.signs]).toEqual([200, signs]);

    expect((await api("DELETE", path)).status).toBe(204);
    expect((await api("DELETE", path)).status).toBe(404);
  });

  it("is written once for each version, and for a day that has come", async () => {
    const { id } = await write();
    expect(apiErrorOf(await api("POST", HANDOVERS(), version())).fields).toEqual({
      version: "This version was written down already",
    });
    const at = new Date(context.deps.now() + DAY).toISOString();
    expect(apiErrorOf(await api("POST", `${HANDOVERS()}/${id}/handed`, { at })).fields).toEqual({
      at: "This day is still to come",
    });
    const before = new Date(context.deps.now() - 40 * DAY).toISOString();
    const { body } = await api<OutsideHandover>("POST", `${HANDOVERS()}/${id}/handed`, { at: before });
    expect(body).toMatchObject({ handedAt: before, late: true });
  });

  it("is kept until somebody removes it", async () => {
    for (let number = 0; number < MAX_OUTSIDE_HANDOVERS; number += 1) {
      await write({ version: `1.${number}` });
    }
    const { status } = await api("POST", HANDOVERS(), version({ version: "2" }));
    expect(status).toBe(409);
  });

  it("is written by a key as well, which can't say that it was given, nor remove it", async () => {
    const key = await api<CreatedApiKey>("POST", "me/api-keys", {
      name: "writer",
      level: "write",
      projects: null,
    });
    const as = { headers: { authorization: `Bearer ${key.body.token}` } };
    const { status, body } = await api<OutsideHandover>("POST", HANDOVERS(), version(), as);
    expect([status, body.changedBy]).toEqual([201, "writer"]);
    expect((await api("POST", `${HANDOVERS()}/${body.id}/handed`, {}, as)).status).toBe(403);
    expect((await api("DELETE", `${HANDOVERS()}/${body.id}`, undefined, as)).status).toBe(403);
    expect((await api("PUT", "outside-handovers/settings", { day: 1, days: 30 }, as)).status).toBe(403);
    expect((await api("GET", "outside-handovers", undefined, as)).status).toBe(200);
  });
});

describe("looking whether it is online", () => {
  it("tells what was installed from what was not, and never takes silence for an answer", async () => {
    const nothing = await api("POST", "outside-handovers/look", { site: site.id });
    const nowhere = await api("POST", "outside-handovers/look", { site: null });
    expect([nothing, nowhere].map((refused) => [refused.status, apiErrorOf(refused).code])).toEqual([
      [409, "outside_nothing_handed"],
      [409, "outside_nothing_handed"],
    ]);
    await give();
    await give({ version: "1.3", signs: [{ kind: "closed", path: "/old" }] });
    await write({ version: "1.4" });

    shop.pages["/old"] = { status: 200 };
    expect(await look()).toEqual(["1.4 -", "1.3 missing", "1.2 missing"]);
    shop.pages["/"] = { body: "<p>Manage   cookies</p>" };
    expect(await look()).toEqual(["1.4 -", "1.3 missing", "1.2 installed"]);
    shop.pages["/old"] = { status: 404 };
    shop.pages["/"] = {};
    expect(await look()).toEqual(["1.4 -", "1.3 installed", "1.2 passed"]);
    shop.pages["/"] = { status: 503 };
    expect(await look()).toEqual(["1.4 -", "1.3 unknown", "1.2 unknown"]);

    const { body } = await api<OutsideHandoverList>("GET", HANDOVERS());
    expect(body.handovers.map(({ installedAt }) => installedAt !== null)).toEqual([false, true, true]);
    // It leaves the site's own readings as they were.
    expect((await api<OutsideSite>("GET", `outside-sites/${site.id}`)).body).toMatchObject({
      last: null,
      reading: null,
    });
  });

  it("tells apart two versions that are recognised on the same page", async () => {
    await give();
    await give({ version: "1.3", signs: [{ kind: "page", path: "/", contains: ["Choose your cookies"] }] });
    shop.pages["/"] = { body: "<p>Manage cookies</p>" };
    expect(await look()).toEqual(["1.3 missing", "1.2 installed"]);
    shop.pages["/"] = { body: "<p>Choose your cookies</p>" };
    expect(await look()).toEqual(["1.3 installed", "1.2 passed"]);
  });

  it("asks the program on the server of the site, when it has one", async () => {
    await give({ signs: [] });
    const asked = vi.spyOn(outsideDeliveriesOf(context.deps), "versionFor").mockResolvedValue("1.1");
    expect(await look()).toEqual(["1.2 missing"]);
    asked.mockRejectedValue(new Error("It did not answer."));
    expect(await look()).toEqual(["1.2 unknown"]);
    asked.mockResolvedValue("1.2");
    expect(await look()).toEqual(["1.2 installed"]);
  });

  it("leaves a site alone that somebody else is at, and says so", async () => {
    await give();
    outsideSitesOf(context.deps).hold(site.id, "another");
    vi.spyOn(outsideSitesOf(context.deps), "holderOf").mockReturnValue({
      actionId: "another",
      onlyLooks: false,
    });
    expect((await api("POST", "outside-handovers/look", { site: site.id })).status).toBe(409);
    const { body } = await api<ActionEntry>("POST", "outside-handovers/look", {});
    expect((await over(body.id)).status).toBe("succeeded");
    expect(await standings()).toEqual(["1.2 -"]);
    expect(shop.asked).toEqual([]);
  });

  it("forgets what was seen once it is told by something else", async () => {
    const { id } = await give();
    shop.pages["/"] = { body: "Manage cookies" };
    expect(await look()).toEqual(["1.2 installed"]);
    const { body } = await api<OutsideHandover>(
      "PUT",
      `${HANDOVERS()}/${id}`,
      version({ signs: [{ kind: "closed", path: "/old" }] }),
    );
    expect(body).toMatchObject({ seen: null, installedAt: null });
  });
});

describe("the look of each month", () => {
  beforeEach(() => {
    insertChannel(context.deps.db, {
      id: "channel",
      name: "Team",
      type: "webhook",
      config: { type: "webhook" },
      secret: null,
      enabled: true,
      events: defaultNotificationEvents,
      createdAt: new Date(context.deps.now()),
      updatedAt: new Date(context.deps.now()),
    } as unknown as Parameters<typeof insertChannel>[1]);
  });

  it("is off until somebody sets its day", async () => {
    expect(await table()).toMatchObject({ settings: { day: null, days: 30 }, nextAt: null, looking: null });
    await give();
    await turn(62 * DAY);
    expect(shop.asked).toEqual([]);
    expect(told()).toEqual([]);
  });

  it("says once, for all the sites, what should be there and is not", async () => {
    const set = await api<OutsideHandoverTable>("PUT", "outside-handovers/settings", { day: 1, days: 20 });
    expect(set.body.nextAt).not.toBeNull();
    const until = (next: string | null) => Date.parse(next ?? "") - context.deps.now();
    await give();
    await give({ version: "1.3", signs: [] });
    const others = await api<OutsideSite>("POST", "outside-sites", {
      host: "news.example",
      name: "News",
      expectations: [{ kind: "page", path: "/" }],
    });
    site = others.body;
    await give({ version: "7" });

    // The first comes before the time they have is over, or after: the second is always after.
    await turn(until(set.body.nextAt));
    const before = told().length;
    await turn(until((await table()).nextAt));
    const messages = told();
    expect(messages).toHaveLength(before + 1);
    expect(messages.join("\n")).toContain("Versions handed over: 2 versions are not online");
    expect(messages.join("\n")).toMatch(
      /- News: 7 is not online\. Handed over on .+\n- Shop: 1\.2 is not online|- Shop: 1\.2 is not online\. Handed over on .+\n- News: 7 is not online/,
    );
    // Nothing tells that one from the version before, which its page says.
    expect(messages.join("\n")).not.toContain("1.3");

    shop.pages["/"] = { body: "Manage cookies" };
    await turn(until((await table()).nextAt));
    expect(told()).toHaveLength(before + 1);
  });

  it("keeps its turn when only the time they have changes, and none once it is off", async () => {
    const first = await api<OutsideHandoverTable>("PUT", "outside-handovers/settings", { day: 5, days: 30 });
    const second = await api<OutsideHandoverTable>("PUT", "outside-handovers/settings", { day: 5, days: 10 });
    expect(second.body.nextAt).toBe(first.body.nextAt);
    const off = await api<OutsideHandoverTable>("PUT", "outside-handovers/settings", { day: null, days: 10 });
    expect(off.body).toMatchObject({ settings: { day: null, days: 10 }, nextAt: null });
    expect((await api("PUT", "outside-handovers/settings", { day: 31, days: 10 })).status).toBe(400);
  });
});
