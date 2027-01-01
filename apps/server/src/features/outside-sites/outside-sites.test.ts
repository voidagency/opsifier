import {
  type ActionEntry,
  type ActionPage,
  type CreatedApiKey,
  defaultNotificationEvents,
  type OutsideReadingPage,
  type OutsideSite,
  type OutsideSiteList,
  type SaveOutsideSiteRequest,
} from "@opsifier/contract";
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
import { savePanelDomain } from "../server/settings";
import * as backup from "../server-backup/service";
import { outsideSitesOf } from "./service";
import { GOOD, HOST, StandIn } from "./testing";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let context: TestContext;
let cookie: string;
let signedInAt: number;
let site: StandIn;

/** The session of whoever is signed in, which the time that goes by in these tests would end. */
async function session(): Promise<{ cookie: string; origin: string }> {
  if (context.deps.now() - signedInAt > 6 * 60 * MINUTE) {
    const { cookie: fresh } = await authPost(context.app, "login", {
      email: TEST_EMAIL,
      password: TEST_PASSWORD,
    });
    cookie = fresh ?? cookie;
    signedInAt = context.deps.now();
  }
  return { cookie, origin: TEST_ORIGIN };
}

const api = async <T>(path: string, method = "GET", body?: unknown, as?: object) =>
  call<T>(context.app, `/api/v1/outside-sites${path}`, { method, body, ...(as ?? (await session())) });

const wanted = (changes: Partial<SaveOutsideSiteRequest> = {}): SaveOutsideSiteRequest => ({
  host: HOST,
  name: "Shop",
  expectations: [{ kind: "page", path: "/" }, { kind: "closed", path: "/admin" }, { kind: "certificate" }],
  ...changes,
});

async function add(changes: Partial<SaveOutsideSiteRequest> = {}): Promise<OutsideSite> {
  const { status, body } = await api<OutsideSite>("", "POST", wanted(changes));
  expect(status).toBe(201);
  return body;
}

/** Waits for the end of a reading that somebody asked for. */
async function over({ id }: { id: string }): Promise<string> {
  for (let attempt = 0; attempt < 1500; attempt += 1) {
    const { body } = await call<ActionEntry>(context.app, `/api/v1/actions/${id}`, { cookie });
    if (!["queued", "running"].includes(body.status)) {
      return body.status;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("It never ended.");
}

/** Asks for a reading, and waits for its end. */
async function read({ id }: { id: string }): Promise<string[]> {
  context.advance(2 * MINUTE);
  const { status, body } = await api<ActionEntry>(`/${id}/readings`, "POST");
  expect(status).toBe(202);
  expect(await over(body)).toBe("succeeded");
  return found({ id });
}

const history = async ({ id }: { id: string }, query = "") =>
  (await api<OutsideReadingPage>(`/${id}/readings${query}`)).body;
const found = async (one: { id: string }) =>
  (await history(one)).readings[0]?.findings.map(({ state, seen }) => `${state} ${seen}`) ?? [];

/** Lets the schedules begin with what is due, and waits until they are done. */
async function turn(ms = 0): Promise<void> {
  context.advance(ms);
  outsideSitesOf(context.deps).tick();
  await outsideSitesOf(context.deps).settled();
}

const told = () =>
  listDeliveries(context.deps.db)
    .map(({ event, title }) => `${event}: ${title}`)
    .reverse();

beforeEach(async () => {
  context = await createTestContext();
  cookie = await setupAdmin(context.app);
  signedInAt = context.deps.now();
  site = new StandIn({ pages: { "/admin": { status: 403 } } });
  site.shown = { ...GOOD, end: context.deps.now() + 60 * DAY };
  Object.assign(outsideSitesOf(context.deps), {
    reach: site,
    pace: { pauseMs: 0, againMs: 0 },
    bootGraceMs: 0,
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await context.close();
});

describe("the sites elsewhere", () => {
  it("are none until somebody adds one, which is then only read on demand", async () => {
    expect((await api<OutsideSiteList>("")).body).toEqual({ sites: [] });
    const added = await add();
    expect(added).toMatchObject({
      name: "Shop",
      host: HOST,
      witness: "/",
      schedule: null,
      nextAt: null,
      notify: true,
      reading: null,
      last: null,
      changedBy: TEST_EMAIL,
      expectations: [
        { kind: "page", path: "/", status: 200 },
        { kind: "closed", path: "/admin" },
        { kind: "certificate", days: 14 },
      ],
    });
    await turn(30 * DAY);
    expect(site.asked).toEqual([]);
    expect((await api<OutsideSite>(`/${added.id}`)).body).toEqual(added);
    expect((await api(`/nobody`)).status).toBe(404);
  });

  it("are read when somebody asks, and keep what was found", async () => {
    const one = await add();
    expect(await read(one)).toEqual(["held answers", "held closed", "held certificate_valid"]);
    const { sites } = (await api<OutsideSiteList>("")).body;
    expect(sites).toMatchObject([
      { name: "Shop", reading: null, last: { verdict: "held", held: 3, broken: 0, unmeasured: 0 } },
    ]);
    const { readings, next } = await history(one);
    expect([readings.length, next]).toEqual([1, null]);
    expect(readings[0]).toMatchObject({ trigger: "asked", askedBy: TEST_EMAIL, times: 1, verdict: "held" });
    expect(readings[0]?.at).toBe(readings[0]?.until);
  });

  it("are not asked twice at once, nor twice in a minute", async () => {
    const one = await add();
    let go = () => {};
    const get = site.get.bind(site);
    const held = new Promise<void>((resolve) => {
      go = resolve;
    });
    site.get = (url, options) => held.then(() => get(url, options));
    const first = await api<ActionEntry>(`/${one.id}/readings`, "POST");
    expect(first.status).toBe(202);
    expect((await api(`/${one.id}/readings`, "POST")).status).toBe(409);
    expect((await api<OutsideSite>(`/${one.id}`)).body).toMatchObject({
      reading: { actionId: first.body.id },
      atWork: null,
    });
    go();
    expect(await over(first.body)).toBe("succeeded");
    expect((await api<OutsideSite>(`/${one.id}`)).body.reading).toBeNull();
    const again = await api(`/${one.id}/readings`, "POST");
    expect([again.status, again.headers.get("Retry-After")]).toEqual([429, "60"]);
    context.advance(MINUTE);
    const later = await api<ActionEntry>(`/${one.id}/readings`, "POST");
    expect(later.status).toBe(202);
    await over(later.body);
  });

  it("have a name of their own, a project that exists, and an address everybody can type", async () => {
    await add();
    const refusal = async (changes: Partial<SaveOutsideSiteRequest>) => {
      const answer = await api("", "POST", wanted(changes));
      expect(answer.status).toBe(400);
      return apiErrorOf(answer).fields;
    };
    expect(await refusal({ host: "other.example" })).toEqual({ name: "Another site has this name" });
    expect(await refusal({ name: "Other", project: "shop" })).toEqual({ project: "No such project" });
    expect(await refusal({ name: "Other", host: "10.0.0.4" })).toHaveProperty("host");
    expect(await refusal({ name: "Other", schedule: "* * * * *" })).toHaveProperty("schedule");
    expect(await refusal({ name: "Other", ...({ script: "ls" } as object) })).toHaveProperty("script");
  });

  it("keep their history when what is expected changes, and lose it when they are somewhere else", async () => {
    const one = await add();
    await read(one);
    const change = async (changes: Partial<SaveOutsideSiteRequest>) =>
      (await api<OutsideSite>(`/${one.id}`, "PUT", wanted(changes))).body;
    expect((await change({ name: "The shop", reference: "Ticket 7" })).last).toMatchObject({
      verdict: "held",
    });
    expect((await change({ host: "new.shop.example" })).last).toBeNull();
    expect((await history(one)).readings).toEqual([]);

    expect((await api(`/${one.id}`, "DELETE")).status).toBe(204);
    expect((await api(`/${one.id}`, "DELETE")).status).toBe(404);
    expect((await api<OutsideSiteList>("")).body.sites).toEqual([]);
    const { body } = await call<ActionPage>(context.app, "/api/v1/actions", { cookie });
    expect(body.items.map(({ type, title }) => `${type}: ${title}`).slice(0, 2)).toEqual([
      "outside.remove: Look at Shop from outside no more",
      "outside.save: Change how the panel looks at Shop from outside: 3 things are expected of new.shop.example",
    ]);
  });

  it("are dropped while they are read without a trace", async () => {
    const one = await add();
    const get = site.get.bind(site);
    site.get = async (url, options) => {
      await api(`/${one.id}`, "DELETE");
      return get(url, options);
    };
    expect(await over((await api<ActionEntry>(`/${one.id}/readings`, "POST")).body)).toBe("succeeded");
    expect((await api<OutsideSiteList>("")).body.sites).toEqual([]);
  });
});

describe("the history of a site", () => {
  it("is what changed and when, however often it was read", async () => {
    const one = await add();
    await read(one);
    await read(one);
    await read(one);
    site.pages["/admin"] = {};
    await read(one);
    await read(one);
    site.pages["/admin"] = { status: 404 };
    await read(one);

    const { readings } = await history(one);
    expect(readings.map(({ times, verdict }) => [times, verdict])).toEqual([
      [1, "held"],
      [2, "broken"],
      [3, "held"],
    ]);
    const [latest, open, first] = readings;
    const admin = (reading = latest) => reading?.findings.find(({ key }) => key === "closed /admin");
    expect(admin()).toMatchObject({
      state: "held",
      changed: true,
      since: latest?.at,
      params: { status: 404 },
    });
    expect(admin(open)).toMatchObject({ state: "broken", seen: "open", changed: true, since: open?.at });
    expect(admin(first)).toMatchObject({ state: "held", changed: false, since: first?.at });
    // The page never changed, and has been as it should since the first of all.
    expect(latest?.findings[0]).toMatchObject({ key: "page /", changed: false, since: first?.at });
    expect(Date.parse(first?.until ?? "") - Date.parse(first?.at ?? "")).toBe(4 * MINUTE);
  });

  it("is given a page at a time, and never without end", async () => {
    const one = await add();
    for (const status of [403, 200, 403, 200, 403]) {
      site.pages["/admin"] = { status };
      await read(one);
    }
    const first = await history(one, "?limit=2");
    const second = await history(one, `?limit=2&before=${first.next}`);
    const third = await history(one, `?limit=2&before=${second.next}`);
    const ids = [first, second, third].flatMap(({ readings }) => readings.map(({ id }) => id));
    expect(ids).toEqual([...ids].sort((a, b) => b - a));
    expect([ids.length, third.next]).toEqual([5, null]);
    expect((await api(`/${one.id}/readings?limit=0`)).status).toBe(400);
  });
});

describe("a schedule", () => {
  it("reads what is due once, one site after the other, and says when it comes next", async () => {
    const daily = await add({ schedule: "0 3 * * *" });
    const next = Date.parse(daily.nextAt ?? "");
    expect(next).toBeGreaterThan(context.deps.now());
    await add({ name: "Other", host: "other.example", schedule: "0 3 * * *" });
    await turn();
    expect(site.asked).toEqual([]);

    // Three days without the panel are one reading, not three.
    await turn(3 * DAY);
    expect(site.asked).toEqual(["/", "/admin", "/", "/admin"]);
    const { sites } = (await api<OutsideSiteList>("")).body;
    expect(sites.map(({ last }) => last?.verdict)).toEqual(["held", "held"]);
    expect(sites.every(({ nextAt }) => Date.parse(nextAt ?? "") > context.deps.now())).toBe(true);
    expect((await history(daily)).readings[0]).toMatchObject({ trigger: "schedule", askedBy: null });
    await turn();
    expect(site.asked).toHaveLength(4);
  });

  it("keeps its turn when the rest is changed, and has none once it is taken away", async () => {
    const one = await add({ schedule: "0 3 * * *" });
    context.advance(DAY);
    const change = async (changes: Partial<SaveOutsideSiteRequest>) =>
      (await api<OutsideSite>(`/${one.id}`, "PUT", wanted(changes))).body.nextAt;
    expect(await change({ schedule: "0 3 * * *", reference: "Ticket 7" })).toBe(one.nextAt);
    expect(await change({ schedule: "0 4 * * *" })).not.toBe(one.nextAt);
    expect(await change({ schedule: null })).toBeNull();
  });

  it("waits while the server is brought back from a backup, and after a start", async () => {
    await add({ schedule: "0 3 * * *" });
    const restoring = vi.spyOn(backup, "isBeingRestored").mockReturnValue(true);
    await turn(DAY);
    expect(site.asked).toEqual([]);
    restoring.mockReturnValue(false);
    outsideSitesOf(context.deps).bootGraceMs = 2 * DAY;
    await turn();
    expect(site.asked).toEqual([]);
    await turn(DAY);
    expect(site.asked).not.toEqual([]);
  });

  it("goes on with the others when one can't be read, and stops with the panel", async () => {
    await add({ schedule: "0 3 * * *" });
    await add({ name: "Other", host: "other.example", schedule: "0 3 * * *" });
    const addresses = site.addresses.bind(site);
    let failed = false;
    site.addresses = async () => {
      if (!failed) {
        failed = true;
        throw new Error("Nobody thought of this.");
      }
      return addresses();
    };
    await turn(DAY);
    const { sites } = (await api<OutsideSiteList>("")).body;
    expect(sites.map(({ last }) => last?.verdict ?? null).sort()).toEqual(["held", null]);

    site.get = (_url, _options, signal) =>
      new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
    context.advance(DAY);
    outsideSitesOf(context.deps).tick();
    await outsideSitesOf(context.deps).stop();
  });
});

describe("what people are told", () => {
  beforeEach(() => {
    insertChannel(context.deps.db, {
      id: "hook",
      name: "Hook",
      type: "webhook",
      config: { type: "webhook" },
      events: defaultNotificationEvents,
      createdAt: new Date(context.deps.now()),
      updatedAt: new Date(context.deps.now()),
    } as Parameters<typeof insertChannel>[1]);
  });

  const scheduled = (changes: Partial<SaveOutsideSiteRequest> = {}) =>
    add({ schedule: "0 3 * * *", ...changes });

  it("is that something broke, once, then that it is as expected again", async () => {
    await scheduled({ reference: "Ticket 7" });
    await turn(DAY);
    expect(told()).toEqual([]);
    site.pages["/admin"] = {};
    await turn(DAY);
    await turn(DAY);
    // What nobody can measure is neither better nor worse.
    site.pages["/admin"] = { status: 500 };
    await turn(DAY);
    site.pages["/admin"] = {};
    await turn(DAY);
    expect(told()).toEqual(["outsideSite: Shop: 1 thing is not as expected"]);
    site.pages["/admin"] = { status: 404 };
    await turn(DAY);
    await turn(DAY);
    expect(told()).toEqual([
      "outsideSite: Shop: 1 thing is not as expected",
      "outsideSite: Shop: 1 thing is as expected again",
    ]);
  });

  it("leads to the page of the site, at the address that was chosen for the panel", async () => {
    await savePanelDomain(context.deps, { customDomain: "panel.shop.example", serveOnIp: true }, undefined);
    site.pages["/admin"] = {};
    const { id } = await scheduled();
    await turn(DAY);
    expect(listDeliveries(context.deps.db).map(({ body }) => body)).toEqual([
      expect.stringContaining(`https://panel.shop.example/settings/outside-sites/${id}`),
    ]);
  });

  it("is what a schedule finds first, but not what somebody has just looked at", async () => {
    site.pages["/admin"] = {};
    const seen = await scheduled();
    await read(seen);
    await turn(DAY);
    expect(told()).toEqual([]);
    await scheduled({ name: "Other", host: "other.example" });
    await turn(DAY);
    expect(told()).toEqual(["outsideSite: Other: 1 thing is not as expected"]);
  });

  it("is that a site can't be read, the second time only, and that it can again", async () => {
    await scheduled();
    site.pages["/"] = "slow";
    await turn(DAY);
    expect(told()).toEqual([]);
    await turn(DAY);
    await turn(DAY);
    expect(told()).toEqual(["outsideSite: Shop: it can't be read"]);
    site.pages["/"] = {};
    await turn(DAY);
    expect(told()).toEqual([
      "outsideSite: Shop: it can't be read",
      "outsideSite: Shop: it can be read again",
    ]);
  });

  it("is that a certificate ends, again in its last days, and once it has ended", async () => {
    await scheduled({ expectations: [{ kind: "certificate", days: 14 }] });
    site.shown = { ...GOOD, end: context.deps.now() + 16 * DAY };
    for (let day = 0; day < 15; day += 1) {
      await turn(DAY);
    }
    expect(told()).toEqual(Array(2).fill("certificateExpiring: Shop: its certificate ends"));
    site.shown = { ...site.shown, problem: "ended" };
    await turn(DAY);
    await turn(DAY);
    expect(told()).toHaveLength(3);
  });

  it("is nothing of a site that should be kept quiet, nor of what is no longer expected", async () => {
    const quiet = await scheduled({ notify: false });
    await turn(DAY);
    site.pages["/admin"] = {};
    await turn(DAY);
    expect(told()).toEqual([]);
    // It was broken before anybody wanted to hear of it, and still is: that is no news.
    await api(`/${quiet.id}`, "PUT", wanted({ schedule: "0 3 * * *" }));
    await turn(DAY);
    await api(
      `/${quiet.id}`,
      "PUT",
      wanted({ schedule: "0 3 * * *", expectations: [{ kind: "page", path: "/" }] }),
    );
    await turn(DAY);
    expect(told()).toEqual([]);
  });
});

describe("who may do what", () => {
  it("is an administrator for all of it, and a key only to look", async () => {
    const one = await add();
    const made = await call<CreatedApiKey>(context.app, "/api/v1/me/api-keys", {
      method: "POST",
      body: { name: "agent", level: "write", projects: null },
      cookie,
      origin: TEST_ORIGIN,
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const key = { headers: { Authorization: `Bearer ${made.body.token}` } };
    expect((await api("", "GET", undefined, key)).status).toBe(200);
    expect((await api(`/${one.id}/readings`, "GET", undefined, key)).status).toBe(200);
    const asked = await api<ActionEntry>(`/${one.id}/readings`, "POST", undefined, key);
    expect(asked.status).toBe(202);
    await over(asked.body);
    expect((await history(one)).readings[0]?.askedBy).toBe("agent");
    expect((await api("", "POST", wanted({ name: "Other" }), key)).status).toBe(403);
    expect((await api(`/${one.id}`, "PUT", wanted(), key)).status).toBe(403);
    expect((await api(`/${one.id}`, "DELETE", undefined, key)).status).toBe(403);
    expect((await api("", "GET", undefined, {})).status).toBe(401);
  });
});
