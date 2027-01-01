import type {
  ActionDetail,
  ActionEntry,
  Approval,
  CreatedApiKey,
  OutsideDeliveryList,
  OutsideProgram,
  OutsideProgramKey,
  OutsideReadingPage,
  OutsideSite,
  SaveOutsideProgramRequest,
  SaveOutsideSiteRequest,
} from "@opsifier/contract";
import {
  defaultNotificationEvents,
  describeOutsideDelivery,
  describeOutsideFinding,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { outsideDeliveries } from "../../core/db/schema";
import {
  apiErrorOf,
  call,
  createTestContext,
  listenOnLoopback,
  setupAdmin,
  TEST_EMAIL,
  TEST_ORIGIN,
  type TestContext,
} from "../../testing/harness";
import { insertChannel, listDeliveries as listMessages } from "../notifications/repo";
import type { Reach } from "../outside-sites/reach";
import { outsideSitesOf } from "../outside-sites/service";
import { GOOD, HOST, StandIn } from "../outside-sites/testing";
import * as settings from "../server/settings";
import { mostSent } from "./program";
import { findProgram, type ProgramRow } from "./repo";
import { outsideDeliveriesOf } from "./service";
import { Elsewhere } from "./testing";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const STEPS: SaveOutsideProgramRequest["steps"] = {
  current: "cat version",
  prepare:
    'echo "$VERSION is to come after $PREVIOUS"\ncat version >"copy-$PREVIOUS"\necho "$PWD/copy-$PREVIOUS"',
  deliver: 'echo "putting $VERSION there, $SAVED is kept"\necho "$VERSION" >version',
  back: 'echo "from $PREVIOUS to $VERSION with $SAVED"\ncat "$SAVED" >version',
};

/** Commands that wait to be let go on, though not for ever: nobody ends them when a test does. */
const HOLD = "touch began\ni=0\nwhile [ ! -e go ] && [ $i -lt 600 ]; do i=$((i + 1)); sleep 1; done";

/** The site, which shows what the version on its server makes of it. */
class Shop extends StandIn {
  /** What each version breaks. */
  broken: Record<string, string[]> = { "1.4.0": ["/contact"] };
  /** How many times it can't show that page yet, once a version was put there. */
  warmUp = 0;
  /** How many times it still shows the version before, once another was put there. */
  lag = 0;
  /** What it answers first at an address, whatever its version makes of it. */
  readonly first: Record<string, Array<{ status: number }>> = {};

  constructor(private readonly there: Elsewhere) {
    super({ pages: { "/": {}, "/contact": {}, "/admin": { status: 403 } } });
  }

  override get(url: URL, options: Parameters<Reach["get"]>[1], signal?: AbortSignal) {
    const isLate = url.pathname === "/contact" && this.there.read("version") !== "1.3.0\n" && this.lag-- > 0;
    const version = isLate ? "1.3.0" : (this.there.read("version")?.trim() ?? "");
    const isWarming = version !== "1.3.0" && url.pathname === "/contact" && this.warmUp-- > 0;
    this.pages["/contact"] =
      isWarming || this.broken[version]?.includes("/contact") === true ? { status: 500 } : {};
    this.pages["/admin"] = { status: this.broken[version]?.includes("/admin") === true ? 200 : 403 };
    const first = this.first[url.pathname]?.shift();
    if (first !== undefined) {
      this.pages[url.pathname] = first;
    }
    return super.get(url, options, signal);
  }
}

// Real programs run in these, dozens of them at times, which takes a while on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

let context: TestContext;
let panel: Awaited<ReturnType<typeof listenOnLoopback>>;
let cookie: string;
let there: Elsewhere;
let shop: Shop;
let site: OutsideSite;

const send = <T>(method: string, path: string, body?: unknown) =>
  call<T>(context.app, `/api/v1/${path}`, { method, body, cookie, origin: TEST_ORIGIN });
const api = <T>(method: string, path = "", body?: unknown) =>
  send<T>(method, `outside-sites/${site.id}${path}`, body);

const wanted = (changes: Partial<SaveOutsideSiteRequest> = {}): SaveOutsideSiteRequest => ({
  host: HOST,
  name: "Shop",
  expectations: [
    { kind: "page", path: "/" },
    { kind: "page", path: "/contact" },
    { kind: "closed", path: "/admin" },
  ],
  ...changes,
});

/** Writes the program, and puts it with its key on the server of the site. */
async function setUp(
  changes: Partial<SaveOutsideProgramRequest> = {},
  where = there,
): Promise<OutsideProgram> {
  const saved = await api<OutsideProgram>("PUT", "/program", {
    steps: STEPS,
    versions: "1.*",
    settleMinutes: 0,
    ...changes,
  });
  expect(saved.status).toBe(200);
  const key = await api<OutsideProgramKey>("POST", "/program/key");
  expect(key.status).toBe(201);
  where.write("program", saved.body.text);
  where.write("key", key.body.text);
  where.write("version", "1.3.0\n");
  expect(await where.run()).toEqual({ exitCode: 0, said: "" });
  return saved.body;
}

const list = async () => (await api<OutsideDeliveryList>("GET", "/deliveries")).body;
const last = async () => {
  const [newest] = (await list()).deliveries;
  if (newest === undefined) {
    throw new Error("Nothing was put online.");
  }
  return newest;
};
const sentence = async () => describeOutsideDelivery(await last(), "en");

const action = async (id: string) => (await send<ActionDetail>("GET", `actions/${id}`)).body;
async function over(id: string): Promise<ActionDetail> {
  for (let attempt = 0; attempt < 5000; attempt += 1) {
    const found = await action(id);
    if (!["queued", "running"].includes(found.status)) {
      return found;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("It never ended.");
}

async function until(holds: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 5000; attempt += 1) {
    if (await holds()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("It never came to that.");
}

async function begin(path: string, body?: unknown): Promise<string> {
  const { status, body: entry } = await api<ActionEntry>("POST", path, body);
  expect(status).toBe(202);
  return entry.id;
}

/** Asks for something, has the cron of that server come by, and waits for both to be over. */
async function carry(path: string, body?: unknown): Promise<ActionDetail> {
  const id = await begin(path, body);
  const [ended, ran] = await Promise.all([over(id), there.run()]);
  expect(ran).toEqual({ exitCode: 0, said: "" });
  return ended;
}
const deliver = (version: string, note?: string) => carry("/deliveries", { version, note });

const told = () =>
  listMessages(context.deps.db)
    .map(({ event, title }) => `${event}: ${title}`)
    .reverse();

const cancel = (id: string) => send("POST", `actions/${id}/cancel`);
const began = () => until(() => there.read("began") !== null);
const letGo = () => there.write("go", "");
const standing = async () => (await list()).program?.standing;

beforeEach(async () => {
  context = await createTestContext();
  panel = await listenOnLoopback(context.app);
  cookie = await setupAdmin(context.app);
  vi.spyOn(settings, "getPanelDomainSettings").mockReturnValue({
    ...settings.getPanelDomainSettings(context.deps),
    url: panel.url,
  });
  there = new Elsewhere();
  shop = new Shop(there);
  shop.shown = { ...GOOD, end: context.deps.now() + 60 * DAY };
  Object.assign(outsideSitesOf(context.deps), {
    reach: shop,
    pace: { pauseMs: 0, againMs: 0 },
    bootGraceMs: 0,
  });
  insertChannel(context.deps.db, {
    id: "hook",
    name: "Hook",
    type: "webhook",
    config: { type: "webhook" },
    events: defaultNotificationEvents,
    createdAt: new Date(context.deps.now()),
    updatedAt: new Date(context.deps.now()),
  } as Parameters<typeof insertChannel>[1]);
  const deliveries = outsideDeliveriesOf(context.deps);
  deliveries.lookAgainMs = 0;
  deliveries.exchange.lookMs = 1;
  site = (await send<OutsideSite>("POST", "outside-sites", wanted())).body;
});

afterEach(async () => {
  there.remove();
  await panel.close();
  await context.close();
  vi.restoreAllMocks();
});

describe("a new version of a site elsewhere", () => {
  it("goes online, and stays when the site is as it was", async () => {
    await setUp();
    const { id, status, log } = await deliver("1.3.1", "#4021");
    expect(status).toBe("succeeded");
    expect(there.read("version")).toBe("1.3.1\n");
    expect(await last()).toMatchObject({
      id,
      kind: "deliver",
      version: "1.3.1",
      previous: "1.3.0",
      status: "delivered",
      reason: null,
      worse: [],
      already: [],
      note: "#4021",
      askedBy: TEST_EMAIL,
      canGoBack: true,
    });
    expect((await last()).steps.map(({ step, exitCode }) => [step, exitCode])).toEqual([
      ["current", 0],
      ["prepare", 0],
      ["deliver", 0],
      ["current", 0],
      ["current", 0],
    ]);
    expect(await sentence()).toBe("1.3.1 was put online, in place of 1.3.0.");
    expect(log).toContain("As expected now, of what a version can change: 3 of 3.");
    expect(log).toContain("1.3.1 is to come after 1.3.0");
    expect(log).toContain(`putting 1.3.1 there, ${there.folder}/copy-1.3.0 is kept`);
    expect((await list()).program).toMatchObject({ standing: "ready", version: "1.3.1" });

    // What it saw last is there for whoever looks at the site next.
    const { readings } = (await api<OutsideReadingPage>("GET", "/readings")).body;
    expect(readings).toHaveLength(1);
    expect(readings[0]).toMatchObject({ verdict: "held", askedBy: TEST_EMAIL });
  });

  it("doesn't stay when it costs a page: the one before comes back by itself, and the page is named", async () => {
    await setUp();
    const { status, error, log } = await deliver("1.4.0");
    expect(status).toBe("failed");
    expect(there.read("version")).toBe("1.3.0\n");
    const undone = await last();
    expect(undone).toMatchObject({
      version: "1.4.0",
      previous: "1.3.0",
      status: "undone",
      reason: "worse",
      trouble: null,
      canGoBack: false,
    });
    expect(undone.worse.map((finding) => describeOutsideFinding(finding, "en"))).toEqual([
      expect.stringMatching(/\/contact.*500/),
    ]);
    expect(error).toBe("1.4.0 did not stay: something that was as expected no longer was. 1.3.0 is back.");
    expect(log).toMatch(/Not as before: .*\/contact/);
    expect(log).toContain(`from 1.4.0 to 1.3.0 with ${there.folder}/copy-1.3.0`);
    expect(undone.steps.map(({ step }) => step)).toEqual([
      "current",
      "prepare",
      "deliver",
      "current",
      "back",
      "current",
      "current",
    ]);
  });

  it("is told to people, with the page that got worse", async () => {
    await setUp();
    await deliver("1.4.0");
    await until(() => told().length > 0);
    expect(told()).toEqual(["outsideSite: Shop: 1.4.0 did not stay, 1.3.0 is back"]);
    expect(listMessages(context.deps.db)[0]?.body).toContain("/contact");
  });
});

describe("what decides", () => {
  it("is not what was wrong before", async () => {
    shop.broken = { "1.3.0": ["/contact"], "1.4.0": ["/contact"] };
    await setUp();
    expect((await deliver("1.4.0")).status).toBe("succeeded");
    const { status, already } = await last();
    expect([status, already.length]).toEqual(["delivered", 1]);
  });

  it("is a page that shows, without which nothing is even begun", async () => {
    await api("PUT", "", wanted({ expectations: [{ kind: "closed", path: "/admin" }] }));
    await setUp();
    expect((await deliver("1.3.1")).status).toBe("failed");
    expect(await sentence()).toBe(
      "Nothing was changed: no page of the site was as expected before, so nothing would have told whether it got worse.",
    );
    expect((await last()).steps).toEqual([]);
  });

  it("is what the site shows once it had the time it was given", async () => {
    await setUp({ settleMinutes: 5 });
    shop.warmUp = 4;
    expect((await deliver("1.3.1")).status).toBe("succeeded");
    expect(shop.warmUp).toBeLessThan(1);
    expect(await last()).toMatchObject({ status: "delivered", worse: [] });
  });

  it("is not what the version before still answers, right after another was put there", async () => {
    await setUp({ settleMinutes: 5 });
    shop.lag = 1;
    shop.warmUp = 0;
    const id = await begin("/deliveries", { version: "1.4.0" });
    const ran = there.run();
    await until(async () => (await last()).worse.length > 0);
    context.advance(6 * MINUTE);
    const [{ error }] = await Promise.all([over(id), ran]);
    expect(error).toBe("1.4.0 did not stay: something that was as expected no longer was. 1.3.0 is back.");
  });

  it("is a page that opens to everybody as much as one that breaks", async () => {
    shop.broken = { "1.3.1": ["/admin"] };
    await setUp();
    expect((await deliver("1.3.1")).status).toBe("failed");
    expect((await last()).worse.map(({ kind }) => kind)).toEqual(["closed"]);
    expect(there.read("version")).toBe("1.3.0\n");
  });

  it("is only known of what could be read before: it is given another chance, then nothing is begun", async () => {
    await setUp();
    const busy = { status: 429 };
    shop.first["/contact"] = [busy, busy];
    expect((await deliver("1.3.1")).status).toBe("succeeded");

    // Each look at a page that answers so has it read twice.
    shop.first["/contact"] = Array(6).fill(busy);
    const { error, log } = await deliver("1.3.2");
    expect(error).toBe(
      "Nothing was changed: 2 things that are expected of the site could not be read, and nobody would have known whether they got worse.",
    );
    expect(log).toContain("Not read: page /contact. The site stopped answering the panel");
    expect((await last()).steps).toEqual([]);
  });

  it("is a version that is still there once the site was read, and not only when it was put there", async () => {
    // Another tool that looks after the site puts back the one it knows.
    await setUp({ settleMinutes: 5 });
    const sites = outsideSitesOf(context.deps);
    const look = sites.look.bind(sites);
    let looks = 0;
    vi.spyOn(sites, "look").mockImplementation((...args) => {
      looks += 1;
      if (looks === 3) {
        there.write("version", "1.3.0\n");
      }
      return look(...args);
    });
    expect((await deliver("1.3.1")).error).toBe("1.3.1 did not stay: 1.3.0 ran afterwards. 1.3.0 is back.");
  });

  it("is also the version that runs, whatever the site shows", async () => {
    await setUp({ steps: { ...STEPS, deliver: "echo 1.2.9 >version" } });
    expect((await deliver("1.3.1")).error).toBe("1.3.1 did not stay: 1.2.9 ran afterwards. 1.3.0 is back.");
    expect(there.read("version")).toBe("1.3.0\n");
  });
});

describe("what goes wrong over there", () => {
  it("changes nothing when it is what comes before", async () => {
    await setUp({ steps: { ...STEPS, prepare: "echo no room left\nexit 3" } });
    const { error, log } = await deliver("1.3.1");
    expect(error).toBe("Nothing was changed: what comes before a new version failed, with code 3.");
    expect(log).toContain("no room left");
    expect(there.read("version")).toBe("1.3.0\n");
    expect((await last()).canGoBack).toBe(false);
  });

  it("is not said to have changed nothing when what comes before left the site closed", async () => {
    await setUp({ steps: { ...STEPS, prepare: "echo closed >version\necho no room left\nexit 2" } });
    shop.broken = { closed: ["/contact"] };
    expect((await deliver("1.3.1")).error).toBe(
      "1.3.1: what comes before a new version failed, with code 2. Nothing was put online, but the site is not as it was before. Look at the site now.",
    );
    expect(await last()).toMatchObject({ status: "stuck", trouble: "left_worse", canGoBack: true });
    expect((await last()).worse.map((finding) => describeOutsideFinding(finding, "en"))).toEqual([
      expect.stringMatching(/\/contact.*500/),
    ]);
    await until(() => told().length > 0);
    expect(told()).toEqual(["outsideSite: Shop: 1.3.1 needs somebody to look"]);
  });

  it.each([
    ["the way back", { deliver: 'echo "$VERSION" >version' }],
    ["what puts it there", { back: 'echo "$VERSION" >version' }],
  ])("changes nothing without what %s needs", async (_, steps) => {
    const prepare = 'cat version >copy\necho "Done, all is well."';
    await setUp({ steps: { ...STEPS, prepare, ...steps } });
    expect((await deliver("1.3.1")).error).toBe(
      "Nothing was changed: what comes before a new version did not end with the name of what it saved, which a later step needs.",
    );
    expect(there.read("version")).toBe("1.3.0\n");
  });

  it("is not written without what comes before, once a later step needs it", async () => {
    await setUp();
    const refused = await api("PUT", "/program", { steps: { ...STEPS, prepare: null } });
    expect([refused.status, Object.keys(apiErrorOf(refused).fields ?? {})]).toEqual([
      400,
      ["steps.deliver", "steps.back"],
    ]);
  });

  it("brings the one before back when it is the step itself, half done", async () => {
    await setUp({ steps: { ...STEPS, deliver: 'echo "$VERSION" >version\nexit 4' } });
    expect((await deliver("1.3.1")).error).toBe(
      "1.3.1 did not stay: putting it there failed, with code 4. 1.3.0 is back.",
    );
    expect(there.read("version")).toBe("1.3.0\n");
  });

  it("calls somebody when the way back fails too, even for a site that tells nothing else", async () => {
    await api("PUT", "", wanted({ notify: false }));
    await setUp({ steps: { ...STEPS, back: "exit 5" } });
    expect((await deliver("1.4.0")).error).toBe(
      "1.4.0: something that was as expected no longer was. Going back failed, with code 5. Look at the site now.",
    );
    expect(await last()).toMatchObject({ status: "stuck", trouble: "back_failed" });
    await until(() => told().length > 0);
    expect(told()).toEqual(["outsideSite: Shop: 1.4.0 needs somebody to look"]);
  });

  it("says so when the site is no better for being back", async () => {
    await setUp();
    shop.broken = { "1.4.0": ["/contact"], "1.3.0": [] };
    const id = await begin("/deliveries", { version: "1.4.0" });
    const ran = there.run();
    await until(() => there.read("version") === "1.4.0\n");
    shop.broken["1.3.0"] = ["/contact"];
    await Promise.all([over(id), ran]);
    expect(await last()).toMatchObject({ status: "stuck", trouble: "still_worse" });
    expect(await sentence()).toBe(
      "1.4.0: something that was as expected no longer was. 1.3.0 is back, but the site is still not as it was. Look at the site now.",
    );
  });

  it("goes back when that server stopped in the middle, as soon as it was started again", async () => {
    await setUp({ steps: { ...STEPS, deliver: `echo "$VERSION" >version\n${HOLD}` } });
    const id = await begin("/deliveries", { version: "1.3.1" });
    const cut = there.run();
    await began();
    there.cut();
    letGo();
    await cut;
    await there.atRest();
    there.restart();
    const [{ error }] = await Promise.all([over(id), there.run()]);
    expect(error).toBe("1.3.1 did not stay: putting it there failed, with code 255. 1.3.0 is back.");
    expect(there.read("version")).toBe("1.3.0\n");
  });

  it("calls somebody when nothing more is heard of that server", async () => {
    await setUp({ steps: { ...STEPS, deliver: HOLD }, stepMinutes: 10 });
    const id = await begin("/deliveries", { version: "1.3.1" });
    const cut = there.run();
    await began();
    there.cut();
    letGo();
    await cut;
    context.advance(11 * MINUTE);
    expect((await action(id)).status).toBe("running");
    context.advance(2 * MINUTE);
    expect((await over(id)).error).toBe("1.3.1: nothing more was heard of its server. Look at the site now.");
    expect(await last()).toMatchObject({ status: "stuck", reason: "no_news", canGoBack: true });
  });

  it("changes nothing when that server never comes to ask", async () => {
    await setUp();
    const id = await begin("/deliveries", { version: "1.3.1" });
    await until(async () => (await last()).steps.length === 1);
    context.advance(4 * MINUTE);
    expect((await over(id)).error).toBe(
      "Nothing was changed: the program on its server did not come to ask.",
    );
    // It comes back later: what it was asked then is gone.
    expect(await there.run()).toEqual({ exitCode: 0, said: "" });
    expect(there.read("version")).toBe("1.3.0\n");
  });
});

describe("somebody who changes their mind", () => {
  it("is in time while nothing was changed", async () => {
    await setUp({ steps: { ...STEPS, prepare: `${HOLD}\n${STEPS.prepare}` } });
    const id = await begin("/deliveries", { version: "1.3.1" });
    const ran = there.run();
    await began();
    expect((await cancel(id)).status).toBe(200);
    // Nobody can stop what was begun over there. What it leaves behind is read once it is over.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await action(id)).status).toBe("running");
    letGo();
    const [{ status, log }] = await Promise.all([over(id), ran]);
    expect(status).toBe("cancelled");
    expect(log).toContain("The site is as it was before.");
    expect(await sentence()).toBe("Nothing was changed: somebody stopped it.");
    expect((await last()).steps.map(({ step }) => step)).toEqual(["current", "prepare"]);
    expect(there.read("version")).toBe("1.3.0\n");
  });

  it("is told when the site was left worse by what had been begun", async () => {
    await setUp({ steps: { ...STEPS, prepare: `echo closed >version\n${HOLD}` } });
    shop.broken = { closed: ["/contact"] };
    const id = await begin("/deliveries", { version: "1.3.1" });
    const ran = there.run();
    await began();
    await cancel(id);
    letGo();
    await Promise.all([over(id), ran]);
    expect(await sentence()).toBe(
      "1.3.1: somebody stopped it. Nothing was put online, but the site is not as it was before. Look at the site now.",
    );
    await until(() => told().length > 0);
    expect(told()).toEqual(["outsideSite: Shop: 1.3.1 needs somebody to look"]);
  });

  it("is in time as long as the program has not come to take anything", async () => {
    await setUp();
    const id = await begin("/deliveries", { version: "1.3.1" });
    await until(async () => (await last()).steps.length === 1);
    await cancel(id);
    expect((await over(id)).status).toBe("cancelled");
    expect(await sentence()).toBe("Nothing was changed: somebody stopped it.");
  });

  it("has the version before back once something was", async () => {
    await setUp({ steps: { ...STEPS, deliver: `echo "$VERSION" >version\n${HOLD}` } });
    const id = await begin("/deliveries", { version: "1.3.1" });
    const ran = there.run();
    await began();
    await cancel(id);
    letGo();
    const [{ status }] = await Promise.all([over(id), ran]);
    expect(status).toBe("cancelled");
    expect(await sentence()).toBe("1.3.1 did not stay: somebody stopped it. 1.3.0 is back.");
    expect(there.read("version")).toBe("1.3.0\n");
  });

  it("finds the site free again, and hears nothing of what they stopped themselves", async () => {
    await setUp({ steps: { ...STEPS, prepare: `${HOLD}\n${STEPS.prepare}` } });
    const id = await begin("/deliveries", { version: "1.3.1" });
    const ran = there.run();
    await began();
    await cancel(id);
    letGo();
    await Promise.all([over(id), ran]);
    expect((await deliver("1.3.1")).status).toBe("succeeded");
    await until(() => told().length > 0);
    expect(told()).toEqual(["outsideSite: Shop: 1.3.1 is online"]);
  });
});

describe("the way back", () => {
  it("is not begun without what it needs, which somebody may have asked of it since", async () => {
    await setUp({ steps: { current: STEPS.current, deliver: 'echo "$VERSION" >version' } });
    const { id } = await deliver("1.3.1");
    const saved = await api<OutsideProgram>("PUT", "/program", { steps: STEPS, versions: "1.*" });
    there.write("program", saved.body.text);
    await there.run();
    expect(await standing()).toBe("ready");
    const refused = await api("POST", `/deliveries/${id}/back`);
    expect([refused.status, apiErrorOf(refused).code]).toEqual([409, "outside_nothing_saved"]);
  });

  it("is not begun either once nothing is left to tell whether the site is back", async () => {
    await setUp();
    const { id } = await deliver("1.3.1");
    const only = (path: string) => api("PUT", "", wanted({ expectations: [{ kind: "page", path }] }));
    await only("/news");
    const refused = await api("POST", `/deliveries/${id}/back`);
    expect([refused.status, apiErrorOf(refused).code]).toEqual([409, "outside_nothing_to_go_by"]);
    await only("/contact");
    expect((await carry(`/deliveries/${id}/back`)).status).toBe("succeeded");
  });

  it("is there for the last version, once, with the site as it was before it to go by", async () => {
    await setUp();
    const first = await deliver("1.3.1");
    const second = await deliver("1.3.2");
    expect((await list()).deliveries.map(({ version, canGoBack }) => [version, canGoBack])).toEqual([
      ["1.3.2", true],
      ["1.3.1", false],
    ]);
    const old = await api("POST", `/deliveries/${first.id}/back`);
    expect([old.status, apiErrorOf(old).code]).toEqual([409, "outside_no_way_back"]);

    expect((await carry(`/deliveries/${second.id}/back`)).status).toBe("succeeded");
    expect(there.read("version")).toBe("1.3.1\n");
    expect(await last()).toMatchObject({
      kind: "back",
      version: "1.3.1",
      previous: "1.3.2",
      status: "delivered",
      canGoBack: false,
    });
    expect((await list()).deliveries.some(({ canGoBack }) => canGoBack)).toBe(false);
    expect(await sentence()).toBe("1.3.1 was brought back, in place of 1.3.2.");
    expect(told().at(-1)).toBe("outsideSite: Shop: 1.3.1 is back");
  });

  it("is the version before put there again, when nothing else is said of it", async () => {
    await setUp({ steps: { ...STEPS, back: null } });
    const { id } = await deliver("1.3.1");
    const { status, log } = await carry(`/deliveries/${id}/back`);
    expect(status).toBe("succeeded");
    expect(log).toContain("putting 1.3.0 there");
    expect(there.read("version")).toBe("1.3.0\n");
  });

  it("is not taken over what somebody put there since", async () => {
    await setUp();
    const { id } = await deliver("1.3.1");
    there.write("version", "1.3.9\n");
    expect((await carry(`/deliveries/${id}/back`)).error).toBe(
      "Nothing was changed: 1.3.9 runs there now, which another delivery or somebody put there.",
    );
    expect(there.read("version")).toBe("1.3.9\n");
  });

  it("can be tried again once somebody has put right what was in the way", async () => {
    await setUp({ steps: { ...STEPS, back: '[ -e go ]\ncat "$SAVED" >version' } });
    const { id } = await deliver("1.3.1");
    expect((await carry(`/deliveries/${id}/back`)).error).toBe(
      "1.3.0: putting it there failed, with code 1. Look at the site now.",
    );
    expect(there.read("version")).toBe("1.3.1\n");
    letGo();
    expect((await carry(`/deliveries/${id}/back`)).status).toBe("succeeded");
    expect(there.read("version")).toBe("1.3.0\n");
  });

  it("is there for a site that can't even say what it runs", async () => {
    await setUp();
    const { id } = await deliver("1.3.1");
    there.write("version", "\n");
    expect((await carry(`/deliveries/${id}/back`)).status).toBe("succeeded");
    expect(there.read("version")).toBe("1.3.0\n");
  });

  it("is not needed for the version that runs already", async () => {
    await setUp();
    expect((await deliver("1.3.0")).status).toBe("succeeded");
    expect(await sentence()).toBe("Nothing was changed: 1.3.0 runs already.");
    expect((await list()).deliveries[0]?.canGoBack).toBe(false);
  });
});

describe("a panel that stops in the middle", () => {
  const stopIn = async (step: "current" | "prepare" | "deliver") => {
    await setUp({ steps: { ...STEPS, [step]: HOLD } });
    await begin("/deliveries", { version: "1.3.1" });
    const cut = there.run();
    await began();
    there.cut();
    letGo();
    await cut;
    const next = await context.restart();
    const { body } = await call<OutsideDeliveryList>(
      next.app,
      `/api/v1/outside-sites/${site.id}/deliveries`,
      { cookie },
    );
    return body.deliveries[0];
  };

  it("says that somebody has to look, once something had begun to change", async () => {
    expect(await stopIn("deliver")).toMatchObject({
      status: "stuck",
      reason: "panel_stopped",
      previous: "1.3.0",
      canGoBack: true,
    });
    await until(() => told().length > 0);
    expect(told()).toEqual(["outsideSite: Shop: 1.3.1 needs somebody to look"]);
  });

  it("says so as well of what comes before a version, which may have closed the site", async () => {
    expect(await stopIn("prepare")).toMatchObject({ status: "stuck", reason: "panel_stopped" });
  });

  it("says that nothing changed while nothing had", async () => {
    expect(await stopIn("current")).toMatchObject({ status: "stopped", reason: "panel_stopped" });
  });

  it.each([
    [0, { status: "stopped", canGoBack: false }, "1.3.1 was not put online"],
    [1, { status: "stuck", previous: "1.3.0", canGoBack: true }, "1.3.1 needs somebody to look"],
  ])(
    "says it at once when it can't go on after %i looks, for a reason of its own",
    async (looks, ended, headline) => {
      await setUp();
      const sites = outsideSitesOf(context.deps);
      const look = sites.look.bind(sites);
      let looked = 0;
      vi.spyOn(sites, "look").mockImplementation((...args) => {
        looked += 1;
        return looked > looks ? Promise.reject(new Error("The disk is full.")) : look(...args);
      });
      const { status, error } = await over(
        await begin("/deliveries", { version: "1.3.1" }).then(async (id) => {
          await there.run();
          return id;
        }),
      );
      expect([status, error]).toEqual(["failed", "The disk is full."]);
      expect(await last()).toMatchObject({ ...ended, reason: "panel_stopped" });
      expect(told()).toEqual([`outsideSite: Shop: ${headline}`]);

      // And the site is free again.
      vi.mocked(sites.look).mockImplementation(look);
      expect((await api("POST", "/program/version")).status).toBe(202);
    },
  );
});

describe("the program", () => {
  const mine = (key: string | null) =>
    call<string>(context.app, "/api/v1/outside-programs/mine", {
      headers: key === null ? {} : { authorization: `Bearer ${key}` },
      ...(key === null ? { cookie } : {}),
    });
  const keyThere = () => /Bearer (\w+)/.exec(there.read("key") ?? "")?.[1] ?? "";

  it("is not there until somebody writes it", async () => {
    expect((await api("GET", "/program")).status).toBe(404);
    expect((await api("POST", "/program/key")).status).toBe(404);
    expect((await api("POST", "/deliveries", { version: "1.3.1" })).status).toBe(404);
    expect(await list()).toEqual({ program: null, deliveries: [] });
  });

  it("is ready once it was heard of, and only as it is written here", async () => {
    const saved = await api<OutsideProgram>("PUT", "/program", { steps: STEPS });
    expect(saved.body).toMatchObject({
      versions: "*",
      stepMinutes: 15,
      settleMinutes: 5,
      folder: `.opsifier/${HOST}`,
      key: null,
      state: { standing: "no_key", seenAt: null, version: null },
      changedBy: TEST_EMAIL,
    });
    const { text: key } = (await api<OutsideProgramKey>("POST", "/program/key")).body;
    expect(await standing()).toBe("never_seen");

    // Whoever puts it there takes it from the panel, with its key.
    there.write("key", key);
    const taken = await mine(keyThere());
    expect(taken.body).toBe(saved.body.text);
    there.write("program", taken.body);
    await there.run();
    expect(await standing()).toBe("ready");

    there.write("program", `${taken.body}\n# and something else\n`);
    await there.run();
    expect(await standing()).toBe("other_program");
    const refused = await api("POST", "/deliveries", { version: "1.3.1" });
    expect([refused.status, apiErrorOf(refused)]).toEqual([
      409,
      expect.objectContaining({ code: "outside_program_not_ready", params: { problem: "other_program" } }),
    ]);

    context.advance(4 * MINUTE);
    expect(await standing()).toBe("silent");
  });

  it("is tried by asking which version runs, which changes nothing", async () => {
    await setUp();
    const { status, log } = await carry("/program/version");
    expect(status).toBe("succeeded");
    expect(log).toContain("1.3.0");
    const { program, deliveries } = await list();
    expect(program).toMatchObject({ version: "1.3.0", versionAt: expect.any(String) });
    expect(deliveries).toEqual([]);

    there.write("version", "No version here!\n");
    const failed = await carry("/program/version");
    expect(failed.error).toBe("The last line of its first step has to be a version, and is not.");
    expect((await api("PUT", "", wanted())).status).toBe(200);
  });

  it("stays the same as long as it would do the same", async () => {
    const { text, digest } = await setUp();
    context.advance(2 * MINUTE);
    expect((await api("PUT", "", wanted({ name: "The shop, renamed" }))).status).toBe(200);
    const same = await api<OutsideProgram>("PUT", "/program", {
      steps: STEPS,
      versions: "1.*",
      stepMinutes: 30,
    });
    expect(same.body).toMatchObject({ text, digest, stepMinutes: 30, state: { standing: "ready" } });
    const other = await api<OutsideProgram>("PUT", "/program", {
      steps: { ...STEPS, deliver: `${STEPS.deliver}\nclear_cache` },
      versions: "1.*",
    });
    expect(other.body.digest).not.toBe(digest);
    expect(other.body.state.standing).toBe("other_program");
  });

  it("is known by its key alone, and by its last one", async () => {
    await setUp();
    const old = keyThere();
    expect((await mine(null)).status).toBe(401);
    expect((await mine("ops_site_0000")).status).toBe(401);
    expect((await mine(old)).status).toBe(200);
    await api("POST", "/program/key");
    expect((await mine(old)).status).toBe(401);
    expect(await there.run()).toEqual({ exitCode: 1, said: expect.stringContaining("401") });
    expect(await standing()).toBe("never_seen");
  });

  it("holds its key back, which only comes with the answer that made it", async () => {
    await setUp();
    const { body } = await api<OutsideProgram>("GET", "/program");
    expect(body.key).toEqual({ madeAt: expect.any(String), madeBy: TEST_EMAIL });
    expect(JSON.stringify(body)).not.toContain(keyThere());
  });

  it("can't be two, since only one of them would get the new version", async () => {
    const saved = await setUp();
    const twin = new Elsewhere();
    twin.install(saved.text, keyThere());
    await twin.run();
    await there.run();
    expect(await standing()).toBe("two_servers");
    expect((await api("POST", "/deliveries", { version: "1.3.1" })).status).toBe(409);
    context.advance(2 * MINUTE);
    await twin.run();
    await there.run();
    expect(await standing()).toBe("two_servers");
    // The other was taken away: once nothing was heard of it for a while, this one is alone again.
    for (const _ of [1, 2]) {
      context.advance(2 * MINUTE);
      await there.run();
    }
    expect(await standing()).toBe("ready");
    // Another key ends it at once, for the one that is given it, even when the other was the last to ask.
    await twin.run();
    await there.run();
    await twin.run();
    expect(await standing()).toBe("two_servers");
    there.write("key", (await api<OutsideProgramKey>("POST", "/program/key")).body.text);
    await twin.run();
    await there.run();
    expect(await standing()).toBe("ready");
    twin.remove();
  });

  it("is still one after its server was started again, or once the site moved to another", async () => {
    const saved = await setUp();
    there.restart();
    await there.run();
    await there.run();
    expect(await standing()).toBe("ready");
    const next = new Elsewhere();
    next.install(saved.text, keyThere());
    await next.run();
    await next.run();
    expect(await standing()).toBe("ready");
    next.remove();
  });

  it("nor become two before anything was changed", async () => {
    const saved = await setUp({ steps: { ...STEPS, prepare: `${HOLD}\n${STEPS.prepare}` } });
    const twin = new Elsewhere();
    twin.install(saved.text, keyThere());
    const id = await begin("/deliveries", { version: "1.3.1" });
    const ran = there.run();
    await began();
    expect(await twin.run()).toEqual({ exitCode: 0, said: "" });
    expect(twin.read("state/known")).toBeNull();
    letGo();
    const [{ error }] = await Promise.all([over(id), ran]);
    expect(error).toBe(
      "Nothing was changed: two servers ask with the key of this site, and only one would have had it.",
    );
    twin.remove();
  });

  it("stays with its site, whose address doesn't change under it", async () => {
    await setUp();
    const moved = await api("PUT", "", wanted({ host: "www.other.example" }));
    expect([moved.status, Object.keys(apiErrorOf(moved).fields ?? {})]).toEqual([400, ["host"]]);
    expect((await api("DELETE", "/program")).status).toBe(204);
    expect((await mine(keyThere())).status).toBe(401);
    expect((await api("PUT", "", wanted({ host: "www.other.example" }))).status).toBe(200);
  });

  it("only takes the versions it was written for", async () => {
    await setUp();
    for (const version of ["2.0.0", "1.3.1; rm -rf .", "../1.3.1", ""]) {
      const refused = await api("POST", "/deliveries", { version });
      expect([version, refused.status, Object.keys(apiErrorOf(refused).fields ?? {})]).toEqual([
        version,
        400,
        ["version"],
      ]);
    }
  });

  it("asks at the address that was chosen for the panel, over the one it has by itself", async () => {
    vi.mocked(settings.getPanelDomainSettings).mockRestore();
    const chosen = { customDomain: "panel.shop.example", serveOnIp: true };
    expect((await send("PUT", "server/panel-domain", chosen)).status).toBe(200);
    const { source, text } = (await api<OutsideProgram>("PUT", "/program", { steps: STEPS })).body;
    expect(source).toBe("https://panel.shop.example/api/v1/outside-programs/mine");
    expect(text).toContain("panel='https://panel.shop.example/api/v1/outside-programs/turn'");
  });

  it("knows the address of the panel, without which it can't be written", async () => {
    vi.mocked(settings.getPanelDomainSettings).mockReturnValue({
      ...settings.getPanelDomainSettings(context.deps),
      url: null,
    });
    const refused = await api("PUT", "/program", { steps: STEPS });
    expect([refused.status, apiErrorOf(refused).code]).toEqual([409, "no_panel_address"]);
  });
});

describe("while a version is being put online", () => {
  it("nobody else touches that site, nor reads it", async () => {
    await setUp({ steps: { ...STEPS, prepare: `${HOLD}\n${STEPS.prepare}` } });
    const id = await begin("/deliveries", { version: "1.3.1" });
    const ran = there.run();
    await began();
    const seen = async () => {
      const { reading, atWork } = (await api<OutsideSite>("GET", "")).body;
      return { reading, atWork };
    };
    expect(await seen()).toEqual({ reading: null, atWork: id });
    const attempts = await Promise.all([
      api("PUT", "", wanted()),
      api("DELETE"),
      api("POST", "/readings"),
      api("PUT", "/program", { steps: STEPS }),
      api("DELETE", "/program"),
      api("POST", "/program/key"),
      api("POST", "/deliveries", { version: "1.3.2" }),
    ]);
    expect(attempts.map((one) => [one.status, apiErrorOf(one).code])).toEqual(
      attempts.map(() => [409, "outside_site_busy"]),
    );
    expect((await list()).deliveries).toEqual([expect.objectContaining({ id, status: "running" })]);
    letGo();
    await Promise.all([over(id), ran]);
    expect(await seen()).toEqual({ reading: null, atWork: null });
    expect((await api("PUT", "", wanted())).status).toBe(200);
  });

  it("nothing reads that site already: it is not begun before a reading is over", async () => {
    await setUp();
    const sites = outsideSitesOf(context.deps);
    const look = sites.look.bind(sites);
    let goOn = () => {};
    vi.spyOn(sites, "look").mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => {
        goOn = resolve;
      });
      return look(...args);
    });
    const { id } = (await api<ActionEntry>("POST", "/readings")).body;
    await until(() => vi.mocked(sites.look).mock.calls.length > 0);
    const early = await api("POST", "/deliveries", { version: "1.3.1" });
    expect([early.status, apiErrorOf(early).code]).toEqual([409, "outside_site_busy"]);
    expect((await list()).deliveries).toEqual([]);
    goOn();
    await over(id);
    expect((await deliver("1.3.1")).status).toBe("succeeded");
  });

  it("a reading that was due comes right after it, and is not left out until its next time", async () => {
    await setUp({ steps: { ...STEPS, prepare: `${HOLD}\n${STEPS.prepare}` } });
    const sites = outsideSitesOf(context.deps);
    /** A reading that finds what the one before did goes with it, and moves its end. */
    const look = async () => {
      sites.tick();
      await sites.settled();
      return (await api<OutsideReadingPage>("GET", "/readings")).body.readings[0]?.until;
    };
    await api("PUT", "", { ...wanted(), schedule: "0 * * * *" });
    const id = await begin("/deliveries", { version: "1.3.1" });
    const ran = there.run();
    await began();
    const before = await look();
    context.advance(60 * 60_000);
    expect(await look()).toBe(before);

    letGo();
    await Promise.all([over(id), ran]);
    const ended = await look();
    context.advance(60_001);
    const due = await look();
    expect(due).not.toBe(ended);
    // And then no more until its time comes again.
    context.advance(60_001);
    expect(await look()).toBe(due);
  });
});

describe("a disk of the panel that is full", () => {
  it("leaves no delivery under way for ever: how it ended is said once there is room again", async () => {
    await setUp({ steps: { ...STEPS, deliver: `echo "$VERSION" >version\n${HOLD}` } });
    const id = await begin("/deliveries", { version: "1.3.1" });
    const ran = there.run();
    await began();
    const { db } = context.deps;
    const update = db.update.bind(db);
    const full = vi.spyOn(db, "update").mockImplementation((table) => {
      if ((table as unknown) === outsideDeliveries) {
        throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
      }
      return update(table);
    });
    letGo();
    await Promise.all([over(id), ran]);
    expect((await last()).status).toBe("running");
    expect(told()).toEqual([]);

    full.mockRestore();
    // Its program comes by, as it does each minute, and nobody has to ask.
    await there.run();
    expect(told()).toEqual(["outsideSite: Shop: 1.3.1 needs somebody to look"]);
    expect(await last()).toMatchObject({ status: "stuck", reason: "panel_stopped", canGoBack: true });
  });
});

describe("what that server says", () => {
  it("is read as text, whatever it holds, and as much of it as is worth reading", async () => {
    const noise = "perl -e 'print qq(\\e[2J\\e]0;title\\a), qq(x\\n) x 100000'";
    await setUp({ steps: { ...STEPS, current: `${noise}\ncat version` } });
    const { status, log } = await carry("/program/version");
    expect(status).toBe("succeeded");
    expect(log).toContain("1.3.0");
    expect(log).not.toContain("\u001b");
    expect(log.length).toBeLessThan(1_000_000);

    const { program } = await list();
    const row = findProgram(context.deps.db, site.id);
    expect(program?.standing).toBe("ready");
    const exchange = outsideDeliveriesOf(context.deps);
    const id = await begin("/program/version");
    const told = { digest: row?.digest ?? "", who: "w", known: "", code: null, said: "" };
    await until(() => exchange.turn(row as ProgramRow, told).startsWith("do "));
    exchange.turn(row as ProgramRow, { ...told, known: id, code: 0, said: "y\n".repeat(500_000) });
    const lines = (await over(id)).log.split("\n").filter((line) => line.endsWith("y"));
    expect(lines).toHaveLength(mostSent((row as ProgramRow).steps) / 2);
  });
});

describe("who may do what", () => {
  it("is a person for stopping one too, which has other commands run", async () => {
    await setUp({ steps: { ...STEPS, prepare: `${HOLD}\n${STEPS.prepare}` } });
    const { token } = (
      await send<CreatedApiKey>("POST", "me/api-keys", { name: "agent", level: "write", projects: null })
    ).body;
    const id = await begin("/deliveries", { version: "1.3.1" });
    const ran = there.run();
    await began();
    const refused = await call(context.app, `/api/v1/actions/${id}/cancel`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect([refused.status, apiErrorOf(refused).code]).toEqual([403, "session_required"]);
    letGo();
    const [{ status }] = await Promise.all([over(id), ran]);
    expect(status).toBe("succeeded");
  });

  it("is a person for all that changes something: a key only looks, and can ask", async () => {
    await setUp();
    const { token } = (
      await send<CreatedApiKey>("POST", "me/api-keys", { name: "agent", level: "write", projects: null })
    ).body;
    const withKey = <T>(method: string, path: string, body?: unknown) =>
      call<T>(context.app, `/api/v1/${path}`, {
        method,
        body,
        headers: { authorization: `Bearer ${token}` },
      });
    const base = `outside-sites/${site.id}`;
    expect((await withKey("GET", `${base}/deliveries`)).status).toBe(200);
    for (const [method, path, body] of [
      ["GET", `${base}/program`],
      ["PUT", `${base}/program`, { steps: STEPS }],
      ["DELETE", `${base}/program`],
      ["POST", `${base}/program/key`],
      ["POST", `${base}/deliveries`, { version: "1.3.1" }],
    ] as const) {
      expect([method, path, (await withKey(method, path, body)).status]).toEqual([method, path, 403]);
    }

    const asked = await withKey<Approval>("POST", "approvals", {
      reason: "The fix of the contact page",
      calls: [
        { method: "POST", path: `/api/v1/${base}/deliveries`, body: { version: "1.3.1", note: "#4021" } },
      ],
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    expect(asked.body.calls[0]?.what).toEqual({
      action: "outside_delivery",
      title: "Put 1.3.1 of Shop online",
      server: null,
      project: null,
      service: null,
      values: { site: "Shop", value: "1.3.1" },
      addresses: [HOST],
    });
    const { id, revision } = asked.body;
    const approved = await send<Approval>("POST", `approvals/${id}/approve`, { revision });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    await until(async () => (await list()).deliveries.length === 1);
    await Promise.all([over((await last()).id), there.run()]);
    expect(await last()).toMatchObject({ status: "delivered", version: "1.3.1", askedBy: TEST_EMAIL });

    const back = await withKey<Approval>("POST", "approvals", {
      reason: "The contact page was better before",
      calls: [{ method: "POST", path: `/api/v1/${base}/deliveries/${(await last()).id}/back` }],
    });
    expect(back.body.calls[0]?.what).toMatchObject({
      action: "outside_return",
      title: "Bring Shop back to 1.3.0, from 1.3.1",
    });
  });
});
