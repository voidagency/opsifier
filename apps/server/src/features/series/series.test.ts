import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ActionDetail,
  ActionPage,
  CreatedApiKey,
  ProjectList,
  SeriesDetail,
  SeriesList,
  SeriesRecipeInput,
  SeriesState,
  ServiceDetail,
} from "@opsifier/contract";
import { compareSeries, defaultNotificationEvents, MAX_SERIES_POINTS } from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { actions, users } from "../../core/db/schema";
import { apiErrorOf, type TestContext } from "../../testing/harness";
import { type DatabaseTestContext, setupDatabaseTests } from "../databases/testing";
import { insertChannel, listDeliveries } from "../notifications/repo";
import * as notifications from "../notifications/service";
import { noteCapacityReading } from "../project-expiry/capacity";
import { saveExpiry } from "../project-expiry/repo";
import { sweepNow } from "../project-expiry/service";
import { PROXY_SERVICE } from "../projects/network";
import { deleteProject, findProject, insertProject } from "../projects/repo";
import { eventually, holder } from "../sandboxes/testing";
import * as siteTests from "../service-tabs/site-tests/service";
import { findService, saveServiceSpec } from "../services/repo";
import type { AppServiceSpec } from "../services/spec";
import { findSeries, forgetSeries, listSeries } from "./repo";
import { timing as waiting } from "./room";
import { followSeries } from "./service";
import { timing as polling } from "./work";

const IMAGE = "traefik/whoami:v1.10";
const OVER: readonly SeriesState[] = ["passed", "failed", "stopped", "interrupted"];

let suite: DatabaseTestContext;
let context: TestContext;

const db = () => context.deps.db;

async function app(project: string, name = "web"): Promise<void> {
  await suite.api("/projects", "POST", { name: project });
  expect((await suite.api(`/projects/${project}/services`, "POST", { name })).status).toBe(201);
  await suite.api(`/projects/${project}/services/${name}/source`, "PUT", { image: IMAGE });
  expect((await suite.run(`/projects/${project}/services/${name}/deploy`)).status).toBe("succeeded");
}

const read = async (id: string) => (await suite.api<SeriesDetail>(`/series/${id}`)).body;

async function start(recipe: SeriesRecipeInput): Promise<SeriesDetail> {
  const { status, body } = await suite.api<SeriesDetail>("/series", "POST", recipe);
  expect(status, JSON.stringify(body)).toBe(202);
  return body;
}

const over = (id: string) =>
  eventually(
    () => read(id),
    ({ state }) => OVER.includes(state),
  );

const run = async (recipe: SeriesRecipeInput) => over((await start(recipe)).id);

const logOf = async (actionId: string | null) =>
  (await suite.api<ActionDetail>(`/actions/${actionId}`)).body.log;

const projectNames = async () =>
  (await suite.api<ProjectList>("/projects")).body.projects.map(({ name }) => name).sort();

/** What the scripts of the series were given to run, in order. */
const scripts = () =>
  context.docker.execs
    .map(({ options }) => options.command.at(-1) ?? "")
    .filter((script) => script.includes("export project="));

/** What was asked for since, the oldest first, each by its kind and the service it is about. */
async function asked(project: string): Promise<string[]> {
  const { items } = (await suite.api<ActionPage>(`/actions?projectName=${project}&limit=100`)).body;
  return items
    .reverse()
    .map(({ type, serviceName }) => (serviceName === null ? type : `${type} ${serviceName}`));
}

beforeEach(async () => {
  suite = await setupDatabaseTests();
  ({ context } = suite);
  vi.spyOn(polling, "pollMs", "get").mockReturnValue(1);
  vi.spyOn(polling, "startPollMs", "get").mockReturnValue(1);
  vi.spyOn(polling, "startMs", "get").mockReturnValue(20);
  vi.spyOn(waiting, "againMs", "get").mockReturnValue(1);
  await app("shop");
  await app("blog");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await suite.close();
});

describe("a series on copies", () => {
  it("runs the same checks on a copy of each project, and leaves nothing of it", async () => {
    const before = await projectNames();

    const done = await run({
      name: "Contact form",
      ticket: "71234",
      projects: ["shop", "blog"],
      checks: [{ name: "Form", in: "web", script: "echo ok - it shows\necho ok - it sends" }],
    });

    expect(done).toMatchObject({
      name: "Contact form",
      ticket: "71234",
      on: "copies",
      state: "passed",
      askedBy: "admin@example.com",
      counts: { passed: 2, failed: 0, waiting: 0 },
    });
    expect(done.rows).toMatchObject(
      ["shop", "blog"].map((project) => ({
        project,
        state: "passed",
        doing: null,
        copy: null,
        after: null,
        error: null,
        before: [
          {
            check: "Form",
            outcome: "passed",
            omitted: 0,
            points: [
              { name: "it shows", outcome: "passed", note: null, problem: null },
              { name: "it sends", outcome: "passed", note: null, problem: null },
            ],
          },
        ],
      })),
    );
    expect(await projectNames()).toEqual(before);
    expect(findService(db(), "shop", "web")?.spec).not.toHaveProperty("scripts", [expect.anything()]);
    // What was done in the copies has a history of its own, and pushes out nothing of what was done elsewhere.
    const isApart = (project: string) =>
      db()
        .select()
        .from(actions)
        .where(eq(actions.projectName, project))
        .all()
        .map((one) => one.ephemeral);
    expect(new Set(isApart("shop-try-1"))).toEqual(new Set([true]));
    expect(new Set(isApart("shop"))).toEqual(new Set([false]));
  });

  it("starts in the copy what runs in the project, or only what it is told to when it has to be got ready", async () => {
    await app("shop", "worker");
    const checks = [{ name: "Up", in: "web", script: "echo ok" }];

    const deployed = async () =>
      (await asked("shop-try-1")).filter((what) => what.startsWith("service.deploy")).sort();

    await run({ name: "As it runs", projects: ["shop"], checks });
    expect(await deployed()).toEqual(["service.deploy web", "service.deploy worker"]);

    await run({ name: "Got ready", projects: ["shop"], prepare: [{ start: ["worker", "web"] }], checks });
    await run({ name: "One of them", projects: ["shop"], prepare: [{ start: ["web"] }], checks });
    expect(await deployed()).toEqual([
      ...["service.deploy web", "service.deploy web", "service.deploy web"],
      ...["service.deploy worker", "service.deploy worker"],
    ]);
  });

  it("makes a change between two rounds of checks, and tells what it mends from what it doesn't", async () => {
    // The change only takes in one of the two projects.
    context.docker.execHandler = ({ command }) => {
      const script = command.at(-1) ?? "";
      if (!script.includes("test the title")) {
        return undefined;
      }
      const isMended =
        script.includes("export copy='shop-try-1'") && scripts().some((ran) => /mend/.test(ran));
      return { output: `1..2\nok - it opens\n${isMended ? "" : "not "}ok - it has a title\n`, exitCode: 0 };
    };

    const done = await run({
      name: "Title",
      projects: ["shop", "blog"],
      checks: [{ name: "Page", in: "web", script: "test the title" }],
      change: [{ in: "web", script: "mend" }],
    });

    expect(done.state).toBe("failed");
    expect(done.counts).toMatchObject({ passed: 1, failed: 1 });
    const [shop, blog] = done.rows;
    expect(shop).toMatchObject({
      state: "passed",
      before: [{ outcome: "failed" }],
      after: [{ outcome: "passed" }],
    });
    expect(blog).toMatchObject({
      state: "failed",
      before: [{ outcome: "failed" }],
      after: [{ outcome: "failed" }],
    });
    const effects = done.rows.map((row) => compareSeries(row).map(({ name, effect }) => [name, effect]));
    expect(effects).toEqual([
      [
        ["it opens", null],
        ["it has a title", "mended"],
      ],
      [
        ["it opens", null],
        ["it has a title", "still_failing"],
      ],
    ]);
    // The Action says as much to whoever only reads that.
    const action = await suite.waitFor(done.actionId ?? "");
    expect(action).toMatchObject({ status: "failed", error: "Of 2: 1 project fails." });
    expect(action.log).toContain("Page: failed (1 of 2 hold)");
  });

  it("gives each project its own values, in what it names and in what it runs", async () => {
    await app("blog", "front");
    await run({
      name: "Values",
      projects: ["shop", { project: "blog", values: { site: "front", word: 'it\'s "here" $HOME' } }],
      values: { site: "web", word: "there" },
      checks: [{ name: "Word", in: "{{site}}", script: "echo ok - $word" }],
    });

    expect(scripts()).toEqual([
      "export site='web'\nexport word='there'\nexport project='shop'\nexport copy='shop-try-1'\necho ok - $word",
      `export site='front'\nexport word='it'\\''s "here" $HOME'\nexport project='blog'\nexport copy='blog-try-1'\necho ok - $word`,
    ]);
  });

  it("changes the image and the files of a service, and has it take them in when it runs", async () => {
    const done = await start({
      name: "Version",
      projects: [{ project: "shop", values: { version: "v1.11" } }],
      prepare: [
        { in: "web", file: "/etc/site/settings", content: "of {{project}}, not {{ of_its_own }}" },
        { start: ["web"] },
      ],
      checks: [{ name: "Up", in: "web", script: "echo ok" }],
      change: [
        { in: "web", image: "traefik/whoami:{{version}}" },
        { in: "web", file: "/etc/site/settings", content: "new" },
      ],
      keepFailed: true,
    });
    await over(done.id);

    const log = (await suite.waitFor(done.actionId ?? "")).log;
    expect(log).toContain("Giving web the image traefik/whoami:v1.11");
    const made = await asked("shop-try-1");
    // Once to start it, then once for each change it takes in while it runs.
    expect(made.filter((what) => what === "service.deploy web")).toHaveLength(3);
    expect(findService(db(), "shop", "web")?.spec).toMatchObject({ source: { image: IMAGE }, mounts: [] });
  });
});

describe("what can't be tried on a copy", () => {
  const checks = [{ name: "Up", in: "web", script: "echo ok" }];
  const recipe: SeriesRecipeInput = { name: "Apart", projects: ["shop", "blog"], checks };

  /** Gives a service something that the API has an administrator confirm first. */
  function give(name: string, part: Partial<AppServiceSpec>): void {
    const { spec } = findService(db(), "shop", name) ?? {};
    saveServiceSpec(db(), "shop", name, { ...spec, ...part } as AppServiceSpec, new Date());
  }
  const folder = (hostPath: string) => ({
    mounts: [{ type: "bind" as const, hostPath, mountPath: "/given", acknowledgeRisk: false }],
  });
  const FOLDER = "it works in /srv/shop, which its copy would share";

  it.each([
    ["works in a folder of the server", FOLDER, () => give("web", folder("/srv/shop"))],
    [
      "has a hold on the server",
      "it runs with access to the server, and so would its copy",
      () => give("web", folder("/run/app.sock")),
    ],
    [
      "calls a database that is not in the project",
      "DB_HOST gives it the address of a database that is not in the project",
      () => suite.api("/projects/shop/services/web/environment", "PUT", { env: "DB_HOST=192.0.2.10" }),
    ],
  ])("is a project one of whose services %s: it says so, and nothing is copied", async (_, why, change) => {
    await change();
    expect((await run(recipe)).rows).toMatchObject([
      { state: "undone", copy: null, before: null, error: `web can't be tried on a copy: ${why}.` },
      { state: "passed", error: null },
    ]);
    expect(await asked("shop-try-1")).toEqual([]);

    // No more when it is a step that starts it.
    const named = await run({ ...recipe, projects: ["shop"], prepare: [{ start: ["web"] }] });
    expect(named.rows).toMatchObject([{ state: "undone", error: expect.stringContaining(why) }]);
    expect(await asked("shop-try-1")).toEqual([]);
  });

  it("is only what would be started: a service that doesn't run, or that the steps leave out, is in nobody's way", async () => {
    await suite.api("/projects/shop/services", "POST", { name: "old" });
    give("old", folder("/srv/shop"));
    expect((await run(recipe)).state).toBe("passed");

    await app("shop", "sync");
    give("sync", folder("/srv/shop"));
    expect((await run(recipe)).rows).toMatchObject([
      { state: "undone", error: `sync can't be tried on a copy: ${FOLDER}.` },
      { state: "passed" },
    ]);
    const without = await run({ ...recipe, prepare: [{ start: ["web"] }] });
    expect(without.state).toBe("passed");
  });

  it("is a stack that keeps its data in volumes, unless a step starts it and fills them", async () => {
    await suite.api("/projects/shop/compose", "POST", { name: "stack" });
    const content =
      "services:\n  db:\n    image: mysql:9\n    volumes: [data:/var/lib/mysql]\nvolumes:\n  data: {}\n";
    await suite.api("/projects/shop/services/stack/compose/source", "PUT", { type: "inline", content });
    expect((await suite.run("/projects/shop/services/stack/deploy")).status).toBe("succeeded");

    expect((await run(recipe)).rows[0]).toMatchObject({
      state: "undone",
      error:
        "stack can't be tried on a copy: the volumes of a Compose stack are not copied, so its copy would start empty.",
    });
    const filled = await run({ ...recipe, projects: ["shop"], prepare: [{ start: ["stack", "web"] }] });
    expect(filled.rows).toMatchObject([{ state: "passed", error: null }]);
  });

  it("is a registry, whose images are not copied", async () => {
    const made = await suite.api<ServiceDetail>("/projects/shop/registries", "POST", { name: "images" });
    await suite.waitFor(made.body.activeAction?.id ?? "");
    expect((await run(recipe)).rows[0]).toMatchObject({
      state: "undone",
      error: "images can't be tried on a copy: its images are not copied, so its copy would start empty.",
    });
  });

  it("is looked at again each time, as a service can be given a folder while the series waits for room", async () => {
    const measured = (memoryPercent: number) =>
      noteCapacityReading(context.deps, {
        memoryPercent,
        cpuPercent: 10,
        diskPercent: 10,
        at: context.deps.now(),
      });
    measured(95);
    const { id, actionId } = await start({ ...recipe, projects: ["shop"] });
    await eventually(
      () => logOf(actionId),
      (log) => log.includes("memory at 95%"),
    );
    give("web", folder("/srv/shop"));
    measured(10);

    expect((await over(id)).rows).toMatchObject([
      { state: "undone", error: expect.stringContaining(FOLDER) },
    ]);
    expect(await asked("shop-try-1")).toEqual([]);
  });
});

describe("what a series says of a project", () => {
  const checks = [{ name: "Up", in: "web", script: "echo ok" }];

  it.each([
    ["fails", "echo ok - a\necho not ok - b\necho ok - c # SKIP no shop here", "failed"],
    ["prints nothing and ends with an error", "exit 3", "failed"],
    ["ends well without a word", "sleep 0", "passed"],
    ["applies to nothing there", "echo ok 1 # SKIP no shop here", "skipped"],
    ["says less than it announced", "echo 1..3\necho ok - a", "undone"],
    ["gives up", "echo ok - a\necho Bail out! no database", "undone"],
  ])("goes by what its check found: one that %s", async (_, script, state) => {
    const done = await run({
      name: "One",
      projects: ["shop"],
      checks: [{ name: "Look", in: "web", script }],
    });
    expect(done.rows).toMatchObject([{ state, before: [{ outcome: state }] }]);
    expect(done.state).toBe(state === "passed" ? "passed" : "failed");
  });

  it("makes the other checks when one can't be made, and never takes that for a good answer", async () => {
    await suite.api("/projects/shop/services", "POST", { name: "idle" });
    const done = await run({
      name: "Two",
      projects: ["shop"],
      checks: [{ name: "Idle", in: "idle", script: "echo ok" }, ...checks],
    });
    expect(done.rows).toMatchObject([
      {
        state: "undone",
        before: [
          { check: "Idle", outcome: "undone", points: [{ note: { code: "not_run" } }] },
          { check: "Up", outcome: "passed" },
        ],
      },
    ]);
  });

  it("keeps to itself what a service keeps secret, even when a script prints it", async () => {
    await suite.api("/projects/shop/services/web/environment", "PUT", { env: "API_TOKEN=open-sesame-42" });
    context.docker.execHandler = () => ({
      output: "ok - it signs in with open-sesame-42\nnot ok - it signs out",
      exitCode: 0,
    });
    const done = await run({ name: "Secret", projects: ["shop"], checks });
    expect(done.rows[0]?.before).toMatchObject([
      { points: [{ name: "it signs in with [redacted]" }, { name: "it signs out", outcome: "failed" }] },
    ]);
    expect(JSON.stringify(done)).not.toContain("open-sesame-42");
  });

  it("is not taken for good when a check says less after the change than before it", async () => {
    let isChanged = false;
    context.docker.execHandler = ({ command }) => {
      if (command.at(-1)?.includes("update")) {
        isChanged = true;
        return { output: "", exitCode: 0 };
      }
      return { output: isChanged ? "ok - it opens" : "ok - it opens\nok - it sends", exitCode: 0 };
    };
    const done = await run({
      name: "Less",
      projects: ["shop"],
      checks,
      change: [{ in: "web", script: "update" }],
    });
    expect(done).toMatchObject({ state: "failed", counts: { undone: 1 } });
    expect(done.rows[0]?.after).toMatchObject([
      {
        outcome: "undone",
        points: [
          { name: "it opens", outcome: "passed" },
          { name: "it sends", outcome: "undone", note: { code: "gone" } },
        ],
      },
    ]);
    expect(done.rows.map((row) => compareSeries(row).map(({ name, effect }) => [name, effect]))).toEqual([
      [
        ["it opens", null],
        ["it sends", null],
      ],
    ]);
  });

  it("tells what a change did to a point among more than are described", async () => {
    const LAST = MAX_SERIES_POINTS + 9;
    let isChanged = false;
    context.docker.execHandler = ({ command }) => {
      if (command.at(-1)?.includes("update")) {
        isChanged = true;
        return { output: "", exitCode: 0 };
      }
      const points = Array.from(
        { length: LAST + 1 },
        (_, index) => `${isChanged && index === LAST ? "not " : ""}ok - p${index}`,
      );
      return { output: points.join("\n"), exitCode: 0 };
    };
    const change = [{ in: "web", script: "update" }];
    const [row] = (await run({ name: "Many", projects: ["shop"], checks, change })).rows;
    expect(row?.before).toMatchObject([{ outcome: "passed", omitted: 10 }]);
    expect(row?.after).toMatchObject([{ outcome: "failed", omitted: 10 }]);
    const effects = compareSeries(row ?? { before: null, after: null });
    expect(effects.find(({ name }) => name === `p${LAST}`)?.effect).toBe("broken");
  });

  it("is what the services do, and not how long they take to start", async () => {
    await context.docker.createService({
      Name: PROXY_SERVICE,
      TaskTemplate: { ContainerSpec: { Image: "traefik:3" } },
    });
    await suite.api("/projects/shop/services/web/domains", "POST", {
      host: "shop.example.com",
      port: 80,
      path: "/",
    });
    const seen: string[] = [];
    let silentFor = 0;
    context.docker.execHandler = ({ service, env = [] }) => {
      if (service !== PROXY_SERVICE) {
        seen.push("script");
        return { output: "ok", exitCode: 0 };
      }
      const isCopy = env.includes("PROBE_HOST=shop-try-1_web");
      // Somebody looks at it again and again, and the panel asks it no more than every 15 seconds.
      context.advance(15_000);
      silentFor -= isCopy ? 1 : 0;
      const answers = !isCopy || silentFor < 0;
      seen.push(...(isCopy ? [answers ? "answers" : "silent"] : []));
      return { output: answers ? "opsifier-ok\n" : "opsifier-silent\n", exitCode: 0 };
    };

    silentFor = 6;
    expect((await run({ name: "Slow", projects: ["shop"], checks })).state).toBe("passed");
    expect(seen.slice(seen.lastIndexOf("silent"))).toEqual(["silent", "answers", "script"]);

    // One that never answers is waited for once, and looked at all the same.
    seen.length = 0;
    silentFor = Number.POSITIVE_INFINITY;
    const twice = await run({
      name: "Mute",
      projects: ["shop"],
      checks: [...checks, { name: "Again", in: "web", script: "echo ok" }],
    });
    expect(twice.state).toBe("passed");
    expect(seen.slice(seen.lastIndexOf("silent"))).toEqual(["silent", "script", "script"]);
    const { log } = await suite.waitFor(twice.actionId ?? "");
    expect(log.match(/Waiting for web to answer|web did not answer in time/g)).toHaveLength(2);
  });

  it("leaves what a change could not be made in, with the reason, and goes on with the next project", async () => {
    const done = await run({
      name: "Broken change",
      projects: ["shop", "blog"],
      checks,
      change: [{ in: "web", script: "echo no such module\nexit 1" }],
    });
    expect(done.rows).toMatchObject(
      ["shop", "blog"].map((project) => ({
        project,
        state: "undone",
        copy: null,
        before: [{ outcome: "passed" }],
        after: null,
        error:
          "The script to run in web did not come off: it ended with the code 1. Its last line: no such module",
      })),
    );
    expect(done.counts).toMatchObject({ undone: 2 });
    expect(await projectNames()).toEqual(["blog", "shop"]);
  });

  it("is no good answer while one of them could not be checked, and comes back to that one alone", async () => {
    let isAnswering = false;
    context.docker.execHandler = ({ command }) => ({
      output: isAnswering || command.at(-1)?.includes("project='blog'") ? "ok - a" : "1..3\nok - a",
      exitCode: 0,
    });
    const { id, actionId, state, counts } = await run({ name: "Two", projects: ["shop", "blog"], checks });
    expect([state, counts.passed, counts.undone]).toEqual(["failed", 1, 1]);
    expect((await suite.waitFor(actionId ?? "")).error).toBe("Of 2: 1 project could not be checked.");

    isAnswering = true;
    expect((await suite.api(`/series/${id}/resume`, "POST", {})).status).toBe(202);
    expect(await over(id)).toMatchObject({ state: "passed", counts: { passed: 2 } });
    const times = async (copy: string) =>
      (await asked(copy)).filter((what) => what === "service.deploy web").length;
    expect([await times("shop-try-1"), await times("blog-try-1")]).toEqual([2, 1]);
  });

  it("opens pages of the copy in a browser, a point for each", async () => {
    await app("site");
    await suite.api("/projects/site/services/web/domains", "POST", {
      host: "site.example.com",
      port: 80,
      path: "/",
    });
    const asked = vi.spyOn(siteTests, "startTestRun");
    const done = await run({
      name: "Pages",
      projects: ["site"],
      checks: [
        { name: "Pages", in: "web", pages: ["/", "/contact"] },
        { name: "Again", in: "web", pages: ["/"] },
      ],
    });
    expect(done.rows[0]?.before).toMatchObject([
      { check: "Pages", points: [{ name: "/" }, { name: "/contact" }] },
      { check: "Again", points: [{ name: "/" }] },
    ]);
    expect(done.rows[0]?.error).toBeNull();
    // The first to look at it after it was started gives it the time to show.
    expect(asked.mock.calls.map(([, , request]) => request)).toEqual([
      { kind: "pages", paths: ["/", "/contact"], justDeployed: true },
      { kind: "pages", paths: ["/"] },
    ]);
  });
});

describe("a series with the checks that are ready to use", () => {
  const SIGN_IN = { path: "/login", page: "/account", user: "a", password: "made-for-the-copy" };

  it("has a browser look at the copy, and says each point of what it found", async () => {
    await app("site");
    await suite.api("/projects/site/services/web/domains", "POST", {
      host: "site.example.com",
      port: 80,
      path: "/",
    });
    const asked = vi.spyOn(siteTests, "startTestRun");
    const done = await run({
      name: "Ready",
      projects: ["site"],
      checks: [
        { name: "Cookies", in: "web", firstVisit: { pages: ["/"], refuse: "No" } },
        {
          name: "Sign-in",
          in: "web",
          signIn: SIGN_IN,
        },
        { name: "Key", in: "web", signIn: { ...SIGN_IN, secret: "not a key!" } },
      ],
    });
    expect(asked.mock.calls.map(([, , request]) => request)).toMatchObject([
      { kind: "first-visit", paths: ["/"], refuse: "No", justDeployed: true },
      { kind: "sign-in", path: "/login", page: "/account" },
    ]);
    const [cookies, signIn, key] = done.rows[0]?.before ?? [];
    expect(cookies?.points.map(({ ready }) => ready?.code)).toContain("nothing-sent-before");
    expect(signIn?.points.map(({ ready }) => ready?.code)).toContain("needs-a-code");
    // What the panel refuses of it is said in its words.
    expect(key).toMatchObject({ outcome: "undone", points: [{ note: { code: "not_run" } }] });
    expect(key?.points[0]?.note?.detail).toContain("key of an authenticator");
  });
});

describe("a series on the services themselves", () => {
  it("runs the scripts they have already, and changes nothing in them", async () => {
    for (const project of ["shop", "blog"]) {
      await suite.api(`/projects/${project}/services/web/scripts`, "POST", {
        name: "health",
        script: `echo ${project === "shop" ? "ok" : "not ok"} - it is well`,
      });
    }
    const before = ["shop", "blog"].map((project) => findService(db(), project, "web")?.spec);

    const done = await run({
      name: "Health",
      on: "services",
      projects: ["shop", "blog"],
      checks: [{ name: "Health", in: "web", run: "health" }],
    });

    expect(done.rows).toMatchObject([{ state: "passed" }, { state: "failed" }]);
    expect(["shop", "blog"].map((project) => findService(db(), project, "web")?.spec)).toEqual(before);
    expect(await projectNames()).toEqual(["blog", "shop"]);
    expect(await asked("shop")).not.toContain("project.duplicate");
  });

  it.each([
    [{ checks: [{ name: "Up", in: "web", script: "echo ok" }] }, "checks.0.script"],
    [{ checks: [{ name: "Up", in: "web", run: "up" }], change: [{ start: ["web"] }] }, "change"],
    [{ checks: [{ name: "Up", in: "web", run: "up" }], prepare: [{ start: ["web"] }] }, "prepare"],
    [{ checks: [{ name: "Up", in: "web", run: "up" }], keepFailed: true }, "keepFailed"],
  ])("refuses whatever would change something in them", async (part, field) => {
    const recipe = { name: "No", on: "services", projects: ["shop"], ...part };
    const refused = await suite.api("/series", "POST", recipe);
    expect(refused.status).toBe(400);
    expect(Object.keys(apiErrorOf(refused).fields ?? {})).toEqual([field]);
  });
});

describe("a series that somebody stops", () => {
  const recipe: SeriesRecipeInput = {
    name: "Long",
    projects: ["shop", "blog"],
    checks: [{ name: "Slow", in: "web", script: "sleep 30" }],
  };
  const underWay = (id: string) =>
    eventually(
      () => read(id),
      ({ rows }) => rows[0]?.doing === "before",
    );

  it("ends where it is, has the copy it was at go, and goes on later with the projects that are left", async () => {
    const { id } = await start(recipe);
    expect((await underWay(id)).rows).toMatchObject([
      { state: "running", copy: "shop-try-1" },
      { state: "waiting", copy: null },
    ]);
    // Should nobody be there to remove it, the copy goes by itself, with all that it holds.
    expect(findProject(db(), "shop-try-1")).toMatchObject({
      closedNetwork: true,
      expiryDeletesVolumes: true,
    });
    expect(apiErrorOf(await suite.api(`/series/${id}/resume`, "POST", {})).code).toBe("series_running");
    expect(apiErrorOf(await suite.api(`/series/${id}`, "DELETE")).code).toBe("series_running");

    expect((await suite.api(`/series/${id}/stop`, "POST", {})).status).toBe(200);
    const stopped = await over(id);
    expect(stopped).toMatchObject({ state: "stopped", rows: [{ state: "stopped" }, { state: "stopped" }] });
    // Nothing goes on that nobody waits for, and the copy goes by itself.
    const script = await eventually(
      async () => {
        const { items } = (await suite.api<ActionPage>("/actions?projectName=shop-try-1&limit=100")).body;
        return items.find(({ type }) => type === "service.script")?.status;
      },
      (status) => status !== "running",
    );
    expect(script).toBe("cancelled");
    expect(findProject(db(), "shop-try-1")?.expiresAt?.getTime()).toBeLessThanOrEqual(context.deps.now());
    await eventually(
      async () => {
        await sweepNow(context.deps);
        return projectNames();
      },
      (names) => names.length === 2,
    );

    expect(apiErrorOf(await suite.api(`/series/${id}/stop`, "POST", {})).code).toBe("series_over");
    context.docker.execHandler = () => ({ output: "ok", exitCode: 0 });
    expect((await suite.api(`/series/${id}/resume`, "POST", {})).status).toBe(202);
    expect(await over(id)).toMatchObject({ state: "passed", counts: { passed: 2, stopped: 0 } });
    expect(apiErrorOf(await suite.api(`/series/${id}/resume`, "POST", {})).code).toBe("series_complete");
  });

  it("can be stopped before its turn, which is after the one before it", async () => {
    const first = await start(recipe);
    const second = await start({ ...recipe, name: "Next" });
    await underWay(first.id);
    expect((await read(second.id)).state).toBe("waiting");

    await suite.api(`/series/${second.id}/stop`, "POST", {});
    expect(await over(second.id)).toMatchObject({ state: "stopped", rows: [{ state: "stopped" }, {}] });
    await suite.api(`/series/${first.id}/stop`, "POST", {});
    await over(first.id);
    expect(await asked("shop-try-2")).toEqual([]);
  });

  it("is over when its Action is cancelled from the list of them", async () => {
    const { id, actionId } = await start(recipe);
    await underWay(id);
    await suite.api(`/actions/${actionId}/cancel`, "POST", {});
    expect((await over(id)).state).toBe("stopped");
  });

  it("stops by itself when whoever asked for it can do so no longer", async () => {
    const made = await suite.api<CreatedApiKey>("/me/api-keys", "POST", { name: "robot", level: "write" });
    const robot = holder(context, made.body.token);
    context.docker.execHandler = () => ({ output: "ok", exitCode: 0 });
    const asking = await robot<SeriesDetail>("/series", "POST", {
      ...recipe,
      checks: [{ name: "Up", in: "web", script: "x" }],
    });
    expect(asking.status, JSON.stringify(asking.body)).toBe(202);
    expect(asking.body.askedBy).toBe("robot");
    await eventually(
      () => read(asking.body.id),
      ({ rows }) => rows[0]?.copy !== null,
    );
    await suite.api(`/me/api-keys/${made.body.id}`, "DELETE");

    const done = await over(asking.body.id);
    expect(done).toMatchObject({
      state: "stopped",
      rows: [
        { state: "stopped", error: "Whoever asked for this series can no longer do it." },
        { state: "stopped" },
      ],
    });
  });

  it.each([
    ["is no administrator any more", { role: "member" as const }],
    ["had their account turned off", { deactivatedAt: new Date() }],
  ])("stops by itself as well when whoever asked for it %s", async (_, become) => {
    const set = (values: Partial<typeof users.$inferInsert>) =>
      db().update(users).set(values).where(eq(users.email, "admin@example.com")).run();
    context.docker.execHandler = () => {
      set(become);
      return { output: "ok", exitCode: 0 };
    };
    const { id } = await start(recipe);
    await eventually(
      () => findSeries(db(), id)?.state,
      (state) => state === "stopped",
    );
    set({ role: "admin", deactivatedAt: null });
    expect((await read(id)).rows).toMatchObject([
      { state: "stopped", error: "Whoever asked for this series can no longer do it." },
      { state: "stopped", copy: null },
    ]);
  });

  it("goes on without what is gone, or lacks something since, and says so", async () => {
    await app("news");
    const { id } = await start({ ...recipe, projects: ["shop", "blog", "news"] });
    await underWay(id);
    await suite.api(`/series/${id}/stop`, "POST", {});
    await over(id);
    await suite.run("/projects/shop/services/web", "DELETE", { confirm: "web" });
    await suite.run("/projects/blog/services/web", "DELETE", { confirm: "web" });
    await suite.run("/projects/blog", "DELETE", { confirm: "blog" });

    context.docker.execHandler = () => ({ output: "ok", exitCode: 0 });
    expect((await suite.api(`/series/${id}/resume`, "POST", {})).status).toBe(202);
    expect((await over(id)).rows).toMatchObject([
      { state: "undone", error: "There is no service web." },
      { state: "undone", error: "There is no project blog." },
      { state: "passed", error: null },
    ]);
  });

  it("is interrupted when the panel stops in the middle of it, and says so once it is back", async () => {
    const { id } = await start(recipe);
    await underWay(id);
    // As after a cut: nobody was there to write down how it ended.
    const back = followSeries(context.deps);
    expect(await read(id)).toMatchObject({
      state: "interrupted",
      rows: [{ state: "stopped" }, { state: "stopped" }],
    });
    expect(findProject(db(), "shop-try-1")?.expiresAt?.getTime()).toBeLessThanOrEqual(context.deps.now());
    back();
  });

  it("says what it found in a project before the copy of it goes, and keeps that whatever happens then", async () => {
    // Docker takes its time to remove a service.
    let isSlow = true;
    const remove = context.docker.removeService.bind(context.docker);
    vi.spyOn(context.docker, "removeService").mockImplementation(async (name) => {
      await eventually(
        () => isSlow,
        (slow) => !slow,
      );
      return remove(name);
    });
    context.docker.execHandler = () => ({ output: "ok", exitCode: 0 });
    const last = { ...recipe, projects: ["shop"] };
    const { id } = await start(last);
    const leaving = await eventually(
      () => read(id),
      ({ rows }) => rows[0]?.doing === "remove",
    );
    expect(leaving).toMatchObject({ state: "running", counts: { passed: 1 }, rows: [{ state: "passed" }] });
    expect(leaving.rows[0]?.finishedAt).not.toBeNull();

    // All its projects had their turn: there is nothing left to ask for again.
    const back = followSeries(context.deps);
    expect(await read(id)).toMatchObject({ state: "passed", rows: [{ state: "passed", doing: null }] });
    back();
    isSlow = false;
    expect(await over(id)).toMatchObject({ state: "passed" });
  });
});

describe("the room a series takes", () => {
  const recipe: SeriesRecipeInput = {
    name: "Room",
    projects: ["shop"],
    checks: [{ name: "Up", in: "web", script: "echo ok" }],
  };
  const measured = (part: Partial<Record<"memoryPercent" | "cpuPercent" | "diskPercent", number>>) =>
    noteCapacityReading(context.deps, {
      memoryPercent: 10,
      cpuPercent: 10,
      diskPercent: 10,
      at: context.deps.now(),
      ...part,
    });

  it("waits for a server that is busy, and goes on when it is less so", async () => {
    measured({ memoryPercent: 91 });
    const { id, actionId } = await start(recipe);
    await eventually(
      () => read(id),
      ({ rows }) => rows[0]?.doing === "room",
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await read(id)).rows[0]?.doing).toBe("room");
    expect(await asked("shop-try-1")).toEqual([]);

    measured({});
    expect((await over(id)).state).toBe("passed");
    expect((await suite.waitFor(actionId ?? "")).log).toContain("memory at 91% (limit 80%)");
  });

  it("makes no copy on a server whose disk is nearly full, whether or not that holds anybody else back", async () => {
    await suite.api("/server/capacity-gate", "PUT", {
      enabled: false,
      memoryPercent: 80,
      cpuPercent: 80,
      diskPercent: 80,
    });
    measured({ diskPercent: 88 });
    expect((await run(recipe)).rows).toMatchObject([
      { state: "undone", error: expect.stringContaining("disk at 88% (limit 80%)") },
    ]);
    expect(await asked("shop-try-1")).toEqual([]);
  });

  it("gives up on a server that is busy all along", async () => {
    vi.spyOn(waiting, "patienceMs", "get").mockReturnValue(3);
    measured({ cpuPercent: 99 });
    expect((await run(recipe)).rows).toMatchObject([
      {
        state: "undone",
        error: expect.stringContaining("CPU at 99% (limit 80%)"),
      },
    ]);
  });
});

describe("the copies of a series", () => {
  const recipe: SeriesRecipeInput = {
    name: "Copies",
    projects: ["shop"],
    checks: [{ name: "Up", in: "web", script: "echo not ok - it is down" }],
  };

  it("take the next name when something has theirs, and nobody hears how they do", async () => {
    insertChannel(db(), {
      id: "ops",
      name: "ops",
      type: "webhook",
      config: { type: "webhook" },
      events: { ...defaultNotificationEvents, deploy: true },
      createdAt: new Date(context.deps.now()),
      updatedAt: new Date(context.deps.now()),
    } as Parameters<typeof insertChannel>[1]);
    notifications.startNotifications(context.deps);
    await suite.api("/projects", "POST", { name: "shop-try-1" });

    await run(recipe);
    expect(await asked("shop-try-2")).toContain("service.deploy web");
    expect(await projectNames()).toEqual(["blog", "shop", "shop-try-1"]);
    expect(listDeliveries(db()).map(({ title }) => title)).toEqual([]);
    notifications.stopNotifications(context.deps);
  });

  it("take the next name when somebody kept the files of the one that had the first", async () => {
    const { spec } = findService(db(), "shop", "web") ?? {};
    const files = { type: "volume" as const, name: "files", mountPath: "/data" };
    saveServiceSpec(db(), "shop", "web", { ...spec, mounts: [files] } as typeof spec & object, new Date());
    await suite.run("/projects/shop/services/web/deploy");
    await run({ ...recipe, keepFailed: true });
    const kept = join(context.dataDir, "projects", "shop-try-1", "web", "volumes", "files", "theirs.txt");
    writeFileSync(kept, "theirs");
    await suite.api("/projects/shop-try-1/expiry", "DELETE");
    await suite.run("/projects/shop-try-1/services/web", "DELETE", { confirm: "web" });
    await suite.run("/projects/shop-try-1", "DELETE", { confirm: "shop-try-1" });

    expect((await run(recipe)).rows).toMatchObject([{ state: "failed", error: null }]);
    expect(await asked("shop-try-2")).toContain("service.deploy web");
    expect(readFileSync(kept, "utf8")).toBe("theirs");
  });

  it("are not taken for what somebody made since under the name of one, to go at the same time", async () => {
    const theirs: { until?: Date } = {};
    context.docker.execHandler = () => {
      theirs.until ??= findProject(db(), "shop-try-1")?.expiresAt ?? undefined;
      const expiresAt = theirs.until ?? new Date(0);
      deleteProject(db(), "shop-try-1");
      insertProject(db(), "shop-try-1", new Date(context.deps.now() + 1000));
      saveExpiry(db(), "shop-try-1", { expiresAt, deleteVolumes: false }, new Date());
      return { output: "ok", exitCode: 0 };
    };
    expect((await run(recipe)).rows).toMatchObject([{ state: "undone", copy: null }]);
    expect(theirs.until?.getTime()).toBeGreaterThan(context.deps.now());
    const kept = { expiresAt: theirs.until, expiryDeletesVolumes: false };
    expect(findProject(db(), "shop-try-1")).toMatchObject(kept);
  });

  it("stay for a day when the recipe keeps those of the projects that fail, and only those", async () => {
    context.docker.execHandler = ({ command }) => ({
      output: `${command.at(-1)?.includes("project='blog'") ? "" : "not "}ok - it is up`,
      exitCode: 0,
    });
    const done = await run({ ...recipe, projects: ["shop", "blog"], keepFailed: true });
    expect(done.rows).toMatchObject([
      { state: "failed", copy: "shop-try-1" },
      { state: "passed", copy: null },
    ]);
    expect(await projectNames()).toEqual(["blog", "shop", "shop-try-1"]);
    const kept = findProject(db(), "shop-try-1");
    expect(kept).toMatchObject({ closedNetwork: true, expiryDeletesVolumes: true });
    const left = (kept?.expiresAt?.getTime() ?? 0) - context.deps.now();
    expect(left).toBeGreaterThan(23 * 3_600_000);
    expect(left).toBeLessThanOrEqual(24 * 3_600_000);
  });

  it.each([
    ["chose to keep one", null],
    ["gave one a date of their own", 3],
  ])("are left to whoever %s", async (_, days) => {
    const theirs = days === null ? null : new Date(context.deps.now() + days * 24 * 3_600_000);
    context.docker.execHandler = () => {
      const given = theirs === null ? null : { expiresAt: theirs, deleteVolumes: false };
      saveExpiry(db(), "shop-try-1", given, new Date(context.deps.now()));
      return { output: "ok", exitCode: 0 };
    };
    const done = await run({ ...recipe, checks: [{ name: "Up", in: "web", script: "x" }] });
    // It is still there to be found from the series.
    expect(done).toMatchObject({ state: "passed", rows: [{ copy: "shop-try-1", error: null }] });
    expect(findProject(db(), "shop-try-1")).toMatchObject({
      expiresAt: theirs,
      expiryDeletesVolumes: false,
    });
  });

  it("are kept as long as was said, even when the series is gone back to and stopped before their turn", async () => {
    context.docker.execHandler = () => ({ output: "1..3\nok - a", exitCode: 0 });
    const both = { ...recipe, projects: ["shop", "blog"], keepFailed: true };
    const { id } = await run({ ...both, checks: [{ name: "Up", in: "web", script: "sleep 30" }] });
    const until = () => findProject(db(), "blog-try-1")?.expiresAt?.getTime() ?? 0;
    const kept = until();
    expect(kept).toBeGreaterThan(context.deps.now() + 23 * 3_600_000);

    context.docker.execHandler = undefined;
    expect((await suite.api(`/series/${id}/resume`, "POST", {})).status).toBe(202);
    await eventually(
      () => read(id),
      ({ rows }) => rows[0]?.doing === "before",
    );
    await suite.api(`/series/${id}/stop`, "POST", {});
    expect(await over(id)).toMatchObject({
      state: "stopped",
      rows: [{ state: "stopped" }, { state: "stopped", copy: "blog-try-1" }],
    });
    expect(until()).toBe(kept);
  });

  it("go without whoever asked for the series having removed what else is past its date", async () => {
    insertProject(db(), "theirs", new Date(context.deps.now()));
    const past = { expiresAt: new Date(context.deps.now() - 1), deleteVolumes: true };
    saveExpiry(db(), "theirs", past, new Date());
    await run(recipe);
    await eventually(projectNames, (names) => !names.includes("theirs"));
    const { items } = (await suite.api<ActionPage>("/actions?projectName=theirs")).body;
    expect(items.length).toBeGreaterThan(0);
    expect(items.map(({ origin, actorEmail }) => [origin, actorEmail])).toEqual(
      items.map(() => ["system", null]),
    );
  });
});

describe("the list of series", () => {
  const recipe: SeriesRecipeInput = {
    name: "First",
    projects: ["shop"],
    checks: [{ name: "Up", in: "web", script: "echo ok" }],
  };

  it("has the newest first, and forgets one when it is asked to", async () => {
    const first = await run(recipe);
    context.advance(1000);
    const second = await run({ ...recipe, name: "Second" });
    const list = async () => (await suite.api<SeriesList>("/series")).body.series;
    expect((await list()).map(({ name, counts }) => [name, counts.passed])).toEqual([
      ["Second", 1],
      ["First", 1],
    ]);
    expect((await suite.api(`/series/${first.id}`, "DELETE")).status).toBe(204);
    expect((await list()).map(({ id }) => id)).toEqual([second.id]);
    expect(apiErrorOf(await suite.api(`/series/${first.id}`)).code).toBe("not_found");
  });

  it("keeps the newest, and those that are not over", async () => {
    const slow = [{ name: "Slow", in: "web", script: "sleep 30" }];
    for (const name of ["First", "Second", "Third"]) {
      await run({ ...recipe, name });
      context.advance(1000);
    }
    const { id } = await start({ ...recipe, name: "Under way", checks: slow });
    forgetSeries(db(), 2);
    expect(listSeries(db()).map(({ recipe: { name } }) => name)).toEqual(["Under way", "Third", "Second"]);
    forgetSeries(db(), 0);
    expect(listSeries(db()).map(({ recipe: { name } }) => name)).toEqual(["Under way"]);
    await suite.api(`/series/${id}/stop`, "POST", {});
    await over(id);
  });

  it("refuses a recipe that can't be followed to its end, with all that is wrong with it", async () => {
    const refused = await suite.api("/series", "POST", {
      name: "Wrong",
      projects: ["shop", "gone", { project: "blog", values: { site: "front" } }],
      prepare: [{ start: ["web", "db"] }],
      checks: [{ name: "Up", in: "{{site}}", script: "echo ok" }],
    });
    expect(refused.status).toBe(400);
    expect(apiErrorOf(refused).fields).toEqual({
      "checks.0.in": "There is no value for site in shop\nThere is no service front in blog",
      "prepare.0.start.1": "There is no service db in shop, blog",
      "projects.1": "There is no project gone",
    });
    expect((await suite.api<SeriesList>("/series")).body.series).toEqual([]);
  });

  it("is for administrators alone", async () => {
    const made = await suite.api<CreatedApiKey>("/me/api-keys", "POST", {
      name: "reader",
      projects: ["shop"],
    });
    const reader = holder(context, made.body.token);
    expect((await reader("/series")).status).toBe(403);
    expect((await reader("/series", "POST", recipe)).status).toBe(403);
  });
});
