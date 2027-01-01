import type {
  ActionDetail,
  ActionEntry,
  CreatedApiKey,
  OutsideDeliveryList,
  OutsideLogCount,
  OutsideLogCountList,
  OutsideLogRequest,
  OutsideProgram,
  OutsideProgramKey,
  OutsideReadingPage,
  OutsideSite,
  SaveOutsideProgramRequest,
} from "@opsifier/contract";
import {
  describeOutsideLogCount,
  KEPT_OUTSIDE_LOG_COUNTS,
  MAX_OUTSIDE_LOG_DAYS,
  MAX_OUTSIDE_LOG_PATHS,
  OUTSIDE_SILENCE_SECONDS,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { outsideLogCounts } from "../../core/db/schema";
import {
  apiErrorOf,
  type CallResult,
  call,
  createTestContext,
  listenOnLoopback,
  setupAdmin,
  TEST_EMAIL,
  TEST_ORIGIN,
  type TestContext,
} from "../../testing/harness";
import { addDelivery } from "../outside-deliveries/repo";
import { outsideDeliveriesOf } from "../outside-deliveries/service";
import { Elsewhere } from "../outside-deliveries/testing";
import { outsideSitesOf } from "../outside-sites/service";
import { GOOD, HOST, StandIn } from "../outside-sites/testing";
import * as settings from "../server/settings";
import { addCount, type CountRow, listCounts } from "./repo";
import { feature } from "./routes";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

// Real programs run in these, dozens of them at times, which takes a while on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

let context: TestContext;
let panel: Awaited<ReturnType<typeof listenOnLoopback>>;
let cookie: string;
let there: Elsewhere;
let site: OutsideSite;

const send = <T>(method: string, path: string, body?: unknown) =>
  call<T>(context.app, `/api/v1/${path}`, { method, body, cookie, origin: TEST_ORIGIN });
const api = <T>(method: string, path = "", body?: unknown) =>
  send<T>(method, `outside-sites/${site.id}${path}`, body);

/** One day, as it was in Paris. */
const ASKED: OutsideLogRequest = { from: "2026-11-02", until: "2026-11-02", timeZone: "Europe/Paris" };
const line = (at: string, address: string, code: number, agent = "Mozilla/5.0") =>
  `203.0.113.7 - jean [${at} +0100] "GET ${address} HTTP/2.0" ${code} 512 "-" "${agent}"\n`;
const LOG = [
  line("01/Nov/2026:23:59:59", "/", 200),
  line("02/Nov/2026:00:00:00", "/", 200),
  line("02/Nov/2026:09:30:00", "/old?mail=jean@mail.example", 404),
  line("02/Nov/2026:09:30:01", "/old", 404),
  line("02/Nov/2026:18:00:00", "/pay/card", 500),
  line("03/Nov/2026:00:00:00", "/", 200),
].join("");
const ONLY_LOGS = { logs: "cat access.log" };
/** Commands that wait to be let go on, though not for ever: nobody ends them when a test does. */
const HOLD = "touch began\ni=0\nwhile [ ! -e go ] && [ $i -lt 600 ]; do i=$((i + 1)); sleep 1; done";

/** Writes the program, puts it with its key on the server of the site, and has it come by. */
async function setUp(steps: SaveOutsideProgramRequest["steps"] = ONLY_LOGS): Promise<OutsideProgram> {
  const saved = await api<OutsideProgram>("PUT", "/program", { steps });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  const key = await api<OutsideProgramKey>("POST", "/program/key");
  there.write("program", saved.body.text);
  there.write("key", key.body.text);
  there.write("access.log", LOG);
  expect(await there.run()).toEqual({ exitCode: 0, said: "" });
  return saved.body;
}

const list = async () => (await api<OutsideLogCountList>("GET", "/log-counts")).body;
async function last(): Promise<OutsideLogCount> {
  const [newest] = (await list()).counts;
  if (newest === undefined) {
    throw new Error("Nothing was counted.");
  }
  return newest;
}

async function over(id: string): Promise<ActionDetail> {
  for (let attempt = 0; attempt < 5000; attempt += 1) {
    const { body } = await send<ActionDetail>("GET", `actions/${id}`);
    if (!["queued", "running"].includes(body.status)) {
      return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("It never ended.");
}

async function until(holds: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 5000; attempt += 1) {
    if (holds()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("It never came to that.");
}

const ask = (changes: Partial<OutsideLogRequest> = {}) =>
  api<ActionEntry>("POST", "/log-counts", { ...ASKED, ...changes });
async function begin(changes: Partial<OutsideLogRequest> = {}): Promise<string> {
  const { status, body } = await ask(changes);
  expect(status, JSON.stringify(body)).toBe(202);
  return body.id;
}
/** Asks for a count, has the cron of that server come by, and waits for both to be over. */
async function count(changes: Partial<OutsideLogRequest> = {}): Promise<ActionDetail> {
  const id = await begin(changes);
  const [ended, ran] = await Promise.all([over(id), there.run()]);
  expect(ran).toEqual({ exitCode: 0, said: "" });
  return ended;
}

const refusal = (result: CallResult<unknown>) => [result.status, apiErrorOf(result).code];
const exchange = () => outsideDeliveriesOf(context.deps).exchange;

beforeEach(async () => {
  context = await createTestContext();
  panel = await listenOnLoopback(context.app);
  cookie = await setupAdmin(context.app);
  vi.spyOn(settings, "getPanelDomainSettings").mockReturnValue({
    ...settings.getPanelDomainSettings(context.deps),
    url: panel.url,
  });
  there = new Elsewhere();
  const shop = new StandIn({ pages: { "/": {} } });
  shop.shown = { ...GOOD, end: context.deps.now() + 60 * DAY };
  Object.assign(outsideSitesOf(context.deps), {
    reach: shop,
    pace: { pauseMs: 0, againMs: 0 },
    bootGraceMs: 0,
  });
  exchange().lookMs = 1;
  const wanted = { host: HOST, name: "Shop", expectations: [{ kind: "page", path: "/" }] };
  site = (await send<OutsideSite>("POST", "outside-sites", wanted)).body;
});

afterEach(async () => {
  there.remove();
  await panel.close();
  await context.close();
  vi.restoreAllMocks();
});

describe("what the log of a site elsewhere says of a day", () => {
  it("comes back in numbers, and no line of it does", async () => {
    await setUp();
    const { id, status, log } = await count({ paths: ["/old", "/pay/*"], note: "#4021" });
    expect(status).toBe("succeeded");
    expect(await last()).toEqual({
      id,
      status: "counted",
      reason: null,
      params: {},
      from: "2026-11-01T23:00:00.000Z",
      until: "2026-11-02T23:00:00.000Z",
      dates: { first: "2026-11-02", last: "2026-11-02" },
      timeZone: "Europe/Paris",
      except: [],
      agent: null,
      paths: ["/old", "/pay/*"],
      note: "#4021",
      askedBy: TEST_EMAIL,
      at: expect.any(String),
      endedAt: expect.any(String),
      numbers: {
        lines: 6,
        read: 6,
        first: "2026-11-01T22:59:59.000Z",
        last: "2026-11-02T23:00:00.000Z",
        days: [
          {
            date: "2026-11-02",
            from: "2026-11-01T23:00:00.000Z",
            until: "2026-11-02T23:00:00.000Z",
            seen: 4,
            answers: { 200: 1, 404: 2, 500: 1 },
          },
        ],
        paths: [
          { path: "/old", days: [{ 404: 2 }] },
          { path: "/pay/*", days: [{ 500: 1 }] },
        ],
        missing: [{ path: "/old", count: 2 }],
        others: 0,
      },
    });
    expect(log).toContain("4 answers: 200 (1), 404 (2), 500 (1).");
    const kept = JSON.stringify([log, listCounts(context.deps.db, site.id, 20)]);
    expect(kept).not.toMatch(/203\.0|jean|Mozilla/);
  });

  it("is told with what makes it less than it looks", async () => {
    await setUp({ logs: "tail -n 2 access.log" });
    expect((await count()).log).toContain(
      "The log only begins on 2 November 2026 at 18:00: what came before is missing from these numbers, if anybody came.",
    );
  });

  it("is none when nothing came at all, whoever was asked about", async () => {
    await setUp();
    const { status, log } = await count({ from: "2026-11-10", until: "2026-11-10", agent: "Googlebot" });
    expect([status, (await last()).numbers?.days]).toEqual([
      "succeeded",
      [expect.objectContaining({ date: "2026-11-10", seen: 0, answers: {} })],
    ]);
    expect(log).toContain("Its last line is of 3 November 2026 at 00:00");
  });

  it("is asked of a program that does nothing else, and puts nothing online", async () => {
    await setUp();
    expect((await list()).program).toMatchObject({ standing: "ready", counts: true, delivers: false });
    expect(refusal(await api("POST", "/deliveries", { version: "1.3.1" }))).toEqual([
      409,
      "outside_delivers_nothing",
    ]);
    expect(refusal(await api("POST", "/program/version"))).toEqual([409, "outside_delivers_nothing"]);

    // Nobody is asked to approve what can't be.
    const made = await send<CreatedApiKey>("POST", "me/api-keys", { name: "robot", level: "write" });
    const body = { version: "1.3.1" };
    const asked = await call(context.app, "/api/v1/approvals", {
      method: "POST",
      body: {
        reason: "A fix",
        calls: [{ method: "POST", path: `/api/v1/outside-sites/${site.id}/deliveries`, body }],
      },
      headers: { authorization: `Bearer ${made.body.token}` },
    });
    expect(refusal(asked)).toEqual([409, "outside_delivers_nothing"]);

    // Nor does a version that was put there before have a way back, which is a step that is no longer there.
    addDelivery(context.deps.db, {
      id: "past",
      siteId: site.id,
      kind: "deliver",
      status: "delivered",
      version: "1.3.0",
      previous: "1.2.0",
      saved: null,
      note: null,
      askedBy: TEST_EMAIL,
      reason: null,
      trouble: null,
      params: {},
      worse: [],
      held: [],
      already: [],
      steps: [],
      at: new Date(1),
      endedAt: new Date(2),
    });
    const { deliveries } = (await api<OutsideDeliveryList>("GET", "/deliveries")).body;
    expect(deliveries).toMatchObject([{ id: "past", canGoBack: false }]);
  });

  it.each([
    [
      { logs: "cat access.log\nexit 2" },
      {},
      "Nothing was counted: the command that reads the log failed, with code 2.",
    ],
    // On the left of a pipe, as the guide has it.
    [
      { logs: "{ cat access.log nowhere || kill $$; } | grep GET" },
      {},
      "Nothing was counted: the command that reads the log failed, with code 143.",
    ],
    [{ logs: "true" }, {}, "Nothing was counted: the command that reads the log gave no line at all."],
    [
      { logs: "echo hello\necho there" },
      {},
      "Nothing was counted: none of the lines it was given (2) is one of an access log that can be read.",
    ],
    [
      { logs: `sed 's/ "-" "Mozilla.*//' access.log` },
      { agent: "Googlebot" },
      "Nothing was counted: its lines do not say what came, by the name that programs give.",
    ],
  ] as const)("is no number when there is none: %o", async (steps, changes, sentence) => {
    await setUp(steps);
    const { status, error } = await count(changes);
    expect([status, error]).toEqual(["failed", sentence]);
    expect(await last()).toMatchObject({ status: "failed", numbers: null, endedAt: expect.any(String) });
    expect(describeOutsideLogCount(await last(), "en")).toBe(sentence);
    // The next one can be asked for at once.
    expect((await ask()).status).toBe(202);
  });

  it("is nothing when what comes back was cut, and says what came in its place", async () => {
    await setUp();
    there.tool("awk", "#!/bin/sh\ncat >/dev/null\necho 'lines 6'\necho 'awk: out of \u001b[31mmemory' >&2\n");
    const { error, log } = await count();
    expect(error).toBe("Nothing was counted: what came back was not whole.");
    expect(log).toContain("  awk: out of memory");
  });

  it("is whole, however much was asked", async () => {
    await setUp();
    const paths = Array.from({ length: MAX_OUTSIDE_LOG_PATHS }, (_, index) => `/page-${index}`);
    const days = Array.from({ length: MAX_OUTSIDE_LOG_DAYS }, (_, index) => `${index + 1}`.padStart(2, "0"));
    const each = [200, 301, 404, 500, 503];
    const all = days.flatMap((day) =>
      paths.flatMap((path) => each.map((code) => line(`${day}/Oct/2026:12:00:00`, path, code))),
    );
    there.write("access.log", all.join(""));
    const { status, error } = await count({ from: "2026-10-01", until: "2026-10-31", paths });
    expect([status, error]).toEqual(["succeeded", null]);
    const one = { 200: 1, 301: 1, 404: 1, 500: 1, 503: 1 };
    expect((await last()).numbers?.paths).toEqual(paths.map((path) => ({ path, days: days.map(() => one) })));
  });

  it("says that its time was up, and nothing of what it was at", async () => {
    await setUp();
    there.tool(
      "timeout",
      "#!/bin/sh\n[ \"$1\" != --version ] || exit 0\necho 'half a line of 203.0.113.7'\nexit 124\n",
    );
    const { error, log } = await count();
    expect(error).toBe("Nothing was counted: reading the log was not over after 15 min.");
    expect(log).not.toContain("203.0");
  });

  it("is nothing when its server was started again in the middle, and no fault of the command", async () => {
    await setUp({ logs: `${HOLD}\ncat access.log` });
    const id = await begin();
    const ran = there.run();
    await until(() => there.read("began") !== null);
    there.cut();
    there.write("go", "");
    await ran;
    await there.atRest();
    there.restart();
    const [{ error }] = await Promise.all([over(id), there.run()]);
    expect(error).toBe("Nothing was counted: the program on its server was stopped in the middle.");
  });

  it("waits for a program that is still at a count that was given up, and does not take it for gone", async () => {
    await setUp({ logs: `${HOLD}\ncat access.log` });
    const first = await begin();
    const ran = there.run();
    await until(() => there.read("began") !== null);
    context.advance(OUTSIDE_SILENCE_SECONDS * 1000 + 1);
    expect((await list()).program?.standing).toBe("ready");
    await send("POST", `actions/${first}/cancel`);
    await over(first);

    const next = await begin();
    const waiting = async () => (await send<ActionDetail>("GET", `actions/${next}`)).body;
    await vi.waitFor(async () => {
      expect((await waiting()).log).toContain("is still at what it was asked before");
    });
    context.advance(OUTSIDE_SILENCE_SECONDS * 1000 + 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await waiting()).status).toBe("running");
    there.write("go", "");
    await ran;
    await there.run();
    expect((await over(next)).status).toBe("succeeded");

    // One that doesn't come any more is gone all the same.
    context.advance(OUTSIDE_SILENCE_SECONDS * 1000 + 1);
    expect((await list()).program?.standing).toBe("silent");
  });

  it("is nothing when nobody comes to ask", async () => {
    await setUp();
    const id = await begin();
    context.advance(OUTSIDE_SILENCE_SECONDS * 1000 + 1);
    expect((await over(id)).error).toBe(
      "Nothing was counted: the program on its server did not come to ask.",
    );
  });
});

describe("asking for it", () => {
  it("needs a program, one that reads the log, and one that is there", async () => {
    expect((await ask()).status).toBe(404);
    expect(await list()).toEqual({ program: null, counts: [] });

    await api("PUT", "/program", { steps: ONLY_LOGS });
    expect(refusal(await ask())).toEqual([409, "outside_program_not_ready"]);

    await setUp({ current: "cat version", deliver: "true" });
    expect(refusal(await ask())).toEqual([409, "outside_counts_nothing"]);
    expect((await list()).program).toMatchObject({ counts: false, delivers: true });
  });

  it("is about days that were, and no more of them than are kept in mind at once", async () => {
    await setUp();
    const wrong = async (changes: Partial<OutsideLogRequest>) => apiErrorOf(await ask(changes)).fields;
    const ahead = new Date(context.deps.now() + DAY).toISOString();
    expect(await wrong({ from: ahead, until: new Date(context.deps.now() + 2 * DAY).toISOString() })).toEqual(
      {
        from: "This is yet to come",
      },
    );
    expect(await wrong({ from: "2026-09-01T00:00:00Z" })).toEqual({ until: "At most 31 days" });
    expect(await wrong({ paths: ["/a?b"] })).toHaveProperty(["paths.0"]);
    expect((await list()).counts).toEqual([]);
    // Today is not over, and what there is of it can be counted.
    expect((await ask({ until: ahead, from: ASKED.until })).status).toBe(400);
  });

  it("waits for its turn: the program does one thing at a time", async () => {
    await setUp({ logs: `${HOLD}\ncat access.log`, current: "cat version", deliver: "true" });
    const id = await begin();
    const ran = there.run();
    await until(() => there.read("began") !== null);
    for (const again of [
      await ask(),
      await api("POST", "/program/version"),
      await api("POST", "/deliveries", { version: "1.3.1" }),
      await api("PUT", "/program", { steps: ONLY_LOGS }),
      await api("POST", "/program/key"),
      await api("DELETE"),
    ]) {
      expect(refusal(again)).toEqual([409, "outside_site_busy"]);
    }
    expect((await api<OutsideSite>("GET")).body.atWork).toBe(id);
    expect(await last()).toMatchObject({ status: "running", numbers: null, endedAt: null });
    there.write("go", "");
    expect((await Promise.all([over(id), ran]))[0].status).toBe("succeeded");
    expect((await api<OutsideSite>("GET")).body.atWork).toBeNull();
  });

  it("can be given up, whether it was begun or not, which changes nothing over there", async () => {
    await setUp({ logs: `${HOLD}\ncat access.log` });
    const waiting = await begin();
    await send("POST", `actions/${waiting}/cancel`);
    await over(waiting);
    expect(await last()).toMatchObject({ id: waiting, status: "failed", reason: "cancelled" });

    const begun = await begin();
    const ran = there.run();
    await until(() => there.read("began") !== null);
    await send("POST", `actions/${begun}/cancel`);
    await over(begun);
    expect(await last()).toMatchObject({ id: begun, status: "failed", reason: "cancelled", numbers: null });
    // What it tells in the end is not taken for the answer to what is asked next.
    there.write("go", "");
    await ran;
    there.write("access.log", line("02/Nov/2026:10:00:00", "/", 200));
    await count();
    expect((await last()).numbers?.lines).toBe(1);
  });

  it("is nobody's doing when the panel stops in the middle: its next start says so", async () => {
    await setUp({ logs: `${HOLD}\ncat access.log` });
    const begun = await begin();
    const ran = there.run();
    await until(() => there.read("began") !== null);
    await context.deps.actions.stop();
    const kept = () => listCounts(context.deps.db, site.id, 1)[0];
    expect(kept()).toMatchObject({ id: begun, status: "running" });
    feature.ready?.(context.deps);
    expect(kept()).toMatchObject({ id: begun, status: "failed", reason: "panel_stopped" });
    there.write("go", "");
    await ran;
  });

  it("is said to have been left in the middle, when the panel stopped", async () => {
    await setUp();
    await count();
    const { db } = context.deps;
    const [done] = listCounts(db, site.id, 1) as [CountRow];
    const left = { ...done, id: "left", status: "running" as const, numbers: null, endedAt: null };
    addCount(db, { ...left, at: new Date(done.at.getTime() + 1) });
    feature.ready?.(context.deps);
    const { counts } = await list();
    expect(counts.map(({ id, status, reason }) => [id, status, reason])).toEqual([
      ["left", "failed", "panel_stopped"],
      [done.id, "counted", null],
    ]);
    // Nor is one whose Action is gone said to be under way for ever.
    addCount(db, { ...left, id: "lost", at: new Date(done.at.getTime() + 2) });
    expect(await last()).toMatchObject({ id: "lost", status: "failed", reason: "panel_stopped" });
  });
});

describe("a disk of the panel that is full", () => {
  it("leaves none under way for ever, and all of them can be read meanwhile", async () => {
    await setUp();
    const { db } = context.deps;
    const update = db.update.bind(db);
    const full = vi.spyOn(db, "update").mockImplementation((table) => {
      if ((table as unknown) === outsideLogCounts) {
        throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
      }
      return update(table);
    });
    const { id, status } = await count();
    expect(status).toBe("uncertain");
    expect(await last()).toMatchObject({ id, status: "running", numbers: null });

    full.mockRestore();
    expect(await last()).toMatchObject({ id, status: "failed", reason: "panel_stopped" });
  });
});

describe("what is kept of them", () => {
  it("is the last ones, and nothing once the site is gone", async () => {
    await setUp();
    await count();
    const { db } = context.deps;
    const [done] = listCounts(db, site.id, 1) as [CountRow];
    const other = { host: "other.example.com", name: "Other", expectations: [{ kind: "page", path: "/" }] };
    const { id: siteId } = (await send<OutsideSite>("POST", "outside-sites", other)).body;
    addCount(db, { ...done, id: "theirs", siteId, at: new Date(0) });
    for (let index = 1; index <= KEPT_OUTSIDE_LOG_COUNTS; index += 1) {
      addCount(db, { ...done, id: `more-${index}`, at: new Date(done.at.getTime() + index) });
    }
    const ids = (await list()).counts.map(({ id }) => id);
    expect([ids.length, ids[0], ids.at(-1)]).toEqual([
      KEPT_OUTSIDE_LOG_COUNTS,
      `more-${KEPT_OUTSIDE_LOG_COUNTS}`,
      "more-1",
    ]);
    expect(listCounts(db, site.id, 500)).toHaveLength(KEPT_OUTSIDE_LOG_COUNTS);
    expect(listCounts(db, siteId, 500).map(({ id }) => id)).toEqual(["theirs"]);
    const two = await api<OutsideLogCountList>("GET", "/log-counts?limit=2");
    expect(two.body.counts).toHaveLength(2);
    expect((await api("DELETE")).status).toBe(204);
    expect(listCounts(db, site.id, 50)).toEqual([]);
  });
});

describe("who can ask", () => {
  it("is an administrator, or a key of theirs: nothing changes over there, and no line comes from it", async () => {
    await setUp();
    const keyed = async (level: "read" | "write", projects: string[] | null = null) => {
      const made = await send<CreatedApiKey>("POST", "me/api-keys", { name: "robot", level, projects });
      const headers = { authorization: `Bearer ${made.body.token}` };
      const path = `/api/v1/outside-sites/${site.id}/log-counts`;
      return {
        read: (await call(context.app, path, { headers })).status,
        ask: (await call(context.app, path, { method: "POST", body: ASKED, headers })).status,
      };
    };
    await send("POST", "projects", { name: "shop" });
    expect(await keyed("read")).toEqual({ read: 200, ask: 403 });
    expect(await keyed("write", ["shop"])).toEqual({ read: 403, ask: 403 });
    expect(await keyed("write")).toEqual({ read: 200, ask: 202 });
  });
});

describe("a site whose log is being counted", () => {
  it("goes on being read from outside, and is changed by nobody", async () => {
    await setUp({ logs: `${HOLD}\ncat access.log` });
    const sites = outsideSitesOf(context.deps);
    const found = async () => (await api<OutsideReadingPage>("GET", "/readings")).body.readings.length;
    const wanted = {
      host: HOST,
      name: "Shop",
      schedule: "*/15 * * * *",
      expectations: [{ kind: "page", path: "/" }],
    };
    expect((await api("PUT", "", wanted)).status).toBe(200);
    const id = await begin();
    const ran = there.run();
    await until(() => there.read("began") !== null);
    context.advance(15 * MINUTE);
    sites.tick();
    await sites.settled();
    expect(await found()).toBe(1);

    expect((await api<OutsideSite>("GET", "")).body).toMatchObject({ atWork: id, reading: null });
    const busy = [409, "outside_site_busy"];
    expect(refusal(await api("PUT", "", wanted))).toEqual(busy);
    expect(refusal(await api("PUT", "/program", { steps: ONLY_LOGS }))).toEqual(busy);
    expect(refusal(await ask())).toEqual(busy);
    there.write("go", "");
    expect((await Promise.all([over(id), ran]))[0].status).toBe("succeeded");
  });

  it("can be asked for while that site is being read", async () => {
    await setUp();
    const sites = outsideSitesOf(context.deps);
    const look = sites.look.bind(sites);
    let goOn = () => {};
    vi.spyOn(sites, "look").mockImplementation(async (...args) => {
      await new Promise<void>((resolve) => {
        goOn = resolve;
      });
      return look(...args);
    });
    const { id } = (await api<ActionEntry>("POST", "/readings")).body;
    await until(() => vi.mocked(sites.look).mock.calls.length > 0);
    expect(sites.readerOf(site.id)).toEqual({ actionId: id });
    expect((await count()).status).toBe("succeeded");
    goOn();
    expect((await over(id)).status).toBe("succeeded");
  });
});
