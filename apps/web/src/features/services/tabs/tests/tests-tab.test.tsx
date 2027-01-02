// @vitest-environment jsdom
import "../../../../testing/browser-stubs";
import {
  type ActionEntry,
  actionsTopic,
  actionTopic,
  defaultSiteTestSettings,
  type PageProblem,
  type ServiceTests,
  type TestEntry,
  type TestRun,
  type TestRunDetail,
} from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type FakeRoute,
  installFakeServer,
  renderApp,
  resetApp,
  withStatus,
} from "../../../../testing/appHarness";

afterEach(resetApp);

const SERVICE = "/projects/shop/services/web";
const PATH = `${SERVICE}/tests`;
const SITE = "https://shop.example.test";

const service = {
  projectName: "shop",
  name: "web",
  type: "app",
  status: "running",
  replicas: { running: 1, desired: 1 },
  activeAction: null,
  runtimeUncertain: null,
  wake: [],
  lastDeployedAt: "2026-12-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
  source: { type: "image", image: "nginx:alpine", username: null, hasPassword: false },
  notes: "",
  notesHidden: false,
  stopped: false,
  primaryUrl: SITE,
  pendingChanges: false,
  answering: null,
};

const PICTURE = () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } });

const base = (extra: FakeRoute = {}): FakeRoute => ({
  "GET /projects": { projects: [{ name: "shop", createdAt: "2026-01-01T00:00:00.000Z", services: [] }] },
  [`GET ${SERVICE}`]: service,
  [`GET ${SERVICE}/metrics`]: {
    cpuPercent: 0,
    memoryUsedBytes: 0,
    networkRxBytes: 0,
    networkTxBytes: 0,
    readAt: null,
  },
  // What is measured under load has tests of its own.
  [`GET ${SERVICE}/load-checks`]: {
    unavailable: "not_supported",
    fixedPort: false,
    copies: 1,
    limits: { cpus: null, memoryMb: null },
    paths: ["/"],
    checks: [],
  },
  ...extra,
});

const problem = (overrides: Partial<PageProblem>): PageProblem => ({
  level: "error",
  code: "http-status",
  detail: null,
  url: null,
  status: null,
  count: 1,
  ...overrides,
});

const page = (
  title: string,
  project: "desktop" | "phone",
  file: string,
  problems: PageProblem[] = [],
): TestEntry => ({
  title,
  project,
  status: problems.some(({ level }) => level === "error") ? "failed" : "passed",
  durationMs: 640,
  pictures: [{ file, name: "page" }],
  file: null,
  line: null,
  retries: 0,
  errors: [],
  page: {
    url: `${SITE}${title}`,
    title: `Title of ${title}`,
    httpStatus: 200,
    words: 120,
    fingerprint: null,
  },
  problems,
  ready: null,
});

const MISSING = problem({ status: 404 });
const BROKEN = problem({ code: "broken-image", level: "warning", url: `${SITE}/logo.png`, count: 2 });
const WIDE = problem({ code: "wide-page", level: "warning", detail: "24" });

const pagesRun = (overrides: Partial<TestRunDetail> = {}): TestRunDetail => ({
  id: "r1",
  actionId: "r1",
  kind: "pages",
  check: null,
  status: "failed",
  counts: { passed: 2, failed: 2, flaky: 0, skipped: 0 },
  warnings: 2,
  startedAt: "2026-12-16T10:00:00.000Z",
  durationMs: 12_400,
  address: SITE,
  folder: null,
  sent: false,
  playwright: "1.66.0",
  reportBytes: null,
  simulated: false,
  tests: [
    page("/", "desktop", "page-1.jpg", [BROKEN]),
    page("/", "phone", "page-2.jpg", [BROKEN, WIDE]),
    page("/missing", "desktop", "page-3.jpg", [MISSING]),
    page("/missing", "phone", "page-4.jpg", [MISSING]),
  ],
  omitted: 0,
  errors: [],
  notes: [],
  links: ["/about", "/contact"],
  ...overrides,
});

const suiteTest = (overrides: Partial<TestEntry>): TestEntry => ({
  title: "Checkout › pays",
  project: "phone",
  status: "passed",
  durationMs: 1200,
  pictures: [],
  file: "checkout.spec.ts",
  line: 12,
  retries: 0,
  errors: [],
  page: null,
  problems: [],
  ready: null,
  ...overrides,
});

const suiteRun = (overrides: Partial<TestRunDetail> = {}): TestRunDetail =>
  pagesRun({
    id: "r2",
    actionId: "r2",
    kind: "suite",
    counts: { passed: 1, failed: 1, flaky: 1, skipped: 0 },
    warnings: 0,
    address: "http://localhost:3000",
    folder: "tests/e2e",
    reportBytes: 2_400_000,
    links: [],
    tests: [
      suiteTest({}),
      suiteTest({ title: "Cart › is kept", status: "flaky", retries: 1 }),
      suiteTest({
        title: "Checkout › refuses an empty card",
        status: "failed",
        errors: ["Error: expect(locator).toBeVisible() failed"],
        pictures: [{ file: "test-1.png", name: "screenshot" }],
      }),
    ],
    ...overrides,
  });

const headingOf = ({
  tests: _tests,
  omitted: _omitted,
  errors: _errors,
  notes: _notes,
  links: _links,
  ...heading
}: TestRunDetail): TestRun => heading;

const state = (overrides: Partial<ServiceTests> = {}): ServiceTests => ({
  pagesUnavailable: null,
  suiteUnavailable: null,
  hasWorkspace: false,
  address: SITE,
  settings: defaultSiteTestSettings,
  latest: null,
  runs: [],
  ...overrides,
});

const after = (run: TestRunDetail, overrides: Partial<ServiceTests> = {}): ServiceTests =>
  state({ latest: run, runs: [headingOf(run)], ...overrides });

const action = (overrides: Partial<ActionEntry> = {}): ActionEntry => ({
  id: "r1",
  type: "service.pages-check",
  title: "Check the pages of shop/web",
  status: "queued",
  phase: null,
  projectName: "shop",
  serviceName: "web",
  createdAt: "2026-12-16T10:00:00.000Z",
  startedAt: null,
  finishedAt: null,
  error: null,
  hasLog: true,
  actorEmail: "admin@example.com",
  origin: "session",
  originDetail: null,
  ...overrides,
});

const withLog = (entry: ActionEntry, log: string) => ({ ...entry, log, logTruncated: false, logSeq: 1 });

const open = (kind: "app" | "box" = "app") => renderApp(`/projects/shop/${kind}/web/tests`);

const boxService = { ...service, type: "box", source: null };

describe("the tests tab", () => {
  it("says what is missing before the pages can be opened", async () => {
    installFakeServer(base({ [`GET ${PATH}`]: state({ pagesUnavailable: "no_domain", address: null }) }));
    open();

    const check = await screen.findByRole("button", { name: "Check the pages" });
    expect(check.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText("No address to open")).toBeTruthy();
  });

  it("says why nobody can open the site of a server without a password", async () => {
    installFakeServer(base({ [`GET ${PATH}`]: state({ pagesUnavailable: "locked" }) }));
    open();

    expect(await screen.findByText("Every site of this server is locked")).toBeTruthy();
    const check = screen.getByRole("button", { name: "Check the pages" });
    expect(check.getAttribute("aria-disabled")).toBe("true");
  });

  it("still offers a box's own tests when its pages cannot be opened", async () => {
    installFakeServer(
      base({
        [`GET ${SERVICE}`]: boxService,
        [`GET ${PATH}`]: state({ pagesUnavailable: "locked", hasWorkspace: true }),
      }),
    );
    open("box");

    expect(await screen.findByText("No test yet")).toBeTruthy();
    const run = screen.getByRole("button", { name: "Run the project's tests" });
    expect(run.getAttribute("aria-disabled")).not.toBe("true");
  });

  it("asks for a first deployment when nothing at all can run", async () => {
    installFakeServer(
      base({
        [`GET ${PATH}`]: state({ pagesUnavailable: "not_deployed", suiteUnavailable: "not_deployed" }),
      }),
    );
    open();

    expect(await screen.findByText("Nothing to test yet")).toBeTruthy();
  });

  it("checks the pages, follows the run, and shows each page once with both screens", async () => {
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: state(),
        [`POST ${PATH}/runs`]: action(),
        "GET /actions/r1": withLog(action({ status: "running", phase: "tests-image" }), "Preparing.\n"),
        [`GET ${PATH}/runs/r1/files/page-1.jpg`]: PICTURE,
        [`GET ${PATH}/runs/r1/files/page-2.jpg`]: PICTURE,
        [`GET ${PATH}/runs/r1/files/page-3.jpg`]: PICTURE,
        [`GET ${PATH}/runs/r1/files/page-4.jpg`]: PICTURE,
      }),
    );
    const app = open();

    expect(await screen.findByText("No test yet")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Check the pages" }));

    const live = await screen.findByRole("region", { name: "Checking the pages" });
    expect(await within(live).findByText("Preparing.")).toBeTruthy();
    expect(server.calls.find((call) => call.method === "POST")).toMatchObject({
      path: `${PATH}/runs`,
      body: { kind: "pages" },
    });

    server.set({ [`GET ${PATH}`]: after(pagesRun()) });
    app.emit(actionsTopic, action({ status: "failed", error: "1 of 2 pages failed." }));

    // A page with an error is an answer, not a failure of the panel.
    expect(await screen.findByText("Some pages have errors")).toBeTruthy();
    expect(screen.queryByText("The tests did not run")).toBeNull();
    expect(await screen.findByText("1 page has errors, of 2 checked")).toBeTruthy();

    const cards = within(screen.getByRole("list", { name: "Pages" })).getAllByRole("heading", { level: 4 });
    expect(cards.map((card) => card.textContent?.replace("(opens in a new tab)", "").trim())).toEqual([
      "/missing",
      "/",
    ]);
    expect(screen.getByRole("link", { name: /^\/missing/ }).getAttribute("href")).toBe(`${SITE}/missing`);

    const missing = within(screen.getByRole("list", { name: "Problems of /missing" }));
    expect(missing.getAllByRole("listitem")).toHaveLength(1);
    expect(missing.getByText("The page answers with error 404")).toBeTruthy();
    const home = within(screen.getByRole("list", { name: "Problems of /" }));
    expect(home.getByText("(2 times)")).toBeTruthy();
    expect(home.getByText(`${SITE}/logo.png`)).toBeTruthy();
    expect(home.getByText("Wider than the screen by 24 pixels", { exact: false })).toBeTruthy();
    expect(home.getAllByText(/on a phone only/)).toHaveLength(1);

    fireEvent.click(await screen.findByRole("button", { name: "Enlarge: /missing on a phone" }));
    const dialog = await screen.findByRole("dialog", { name: "/missing on a phone" });
    expect(within(dialog).getByRole("img", { name: "/missing on a phone" })).toBeTruthy();
  });

  it("waits for the results of a run that is over before the panel has answered", async () => {
    const done = pagesRun({
      status: "passed",
      counts: { passed: 1, failed: 0, flaky: 0, skipped: 0 },
      warnings: 0,
      tests: [page("/", "desktop", "page-1.jpg")],
    });
    let isOver = false;
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: async () => {
          if (!isOver) {
            return state();
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
          return after(done);
        },
        [`GET ${PATH}/runs/r1/files/page-1.jpg`]: PICTURE,
      }),
    );
    const app = open();
    server.set({
      [`POST ${PATH}/runs`]: () => {
        isOver = true;
        app.emit(actionsTopic, action({ status: "succeeded" }));
        return action();
      },
    });

    fireEvent.click(await screen.findByRole("button", { name: "Check the pages" }));

    expect(await screen.findByText("Every page opened without an error")).toBeTruthy();
    expect(screen.queryByText("The tests did not run")).toBeNull();
    expect(screen.getByText("1 page opened without a problem")).toBeTruthy();
  });

  it("stops what is running, and says so only when that is refused", async () => {
    let refusals = 1;
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: state(),
        [`POST ${PATH}/runs`]: action(),
        "GET /actions/r1": withLog(action({ status: "running" }), ""),
        "POST /actions/r1/cancel": () =>
          refusals-- > 0
            ? withStatus(403, { error: { code: "forbidden", message: "Not yours." } })
            : action({ status: "running" }),
      }),
    );
    const app = open();

    fireEvent.click(await screen.findByRole("button", { name: "Check the pages" }));
    const running = await screen.findByRole("region", { name: "Checking the pages" });
    fireEvent.click(within(running).getByRole("button", { name: "Stop the tests" }));
    expect(await screen.findByText("You don't have access to this.")).toBeTruthy();

    fireEvent.click(within(running).getByRole("button", { name: "Stop the tests" }));
    await waitFor(() => {
      expect(server.calls.filter(({ path }) => path === "/actions/r1/cancel")).toHaveLength(2);
    });
    app.emit(actionsTopic, action({ status: "cancelled" }));

    await waitFor(() => expect(screen.queryByRole("region", { name: "Checking the pages" })).toBeNull());
    expect(screen.queryByText("The tests did not run")).toBeNull();
  });

  it("shows the output of the next run without the end of the one before", async () => {
    const line = (seq: number, text: string) => ({ kind: "log", seq, line: text });
    const next = action({ id: "r2", status: "running" });
    installFakeServer(
      base({
        [`GET ${PATH}`]: state(),
        [`POST ${PATH}/runs`]: action(),
        "GET /actions/r1": withLog(action({ status: "running" }), "Opening the pages\n"),
        "GET /actions/r2": withLog(next, "Waiting for other tests\n"),
      }),
    );
    const app = open();

    fireEvent.click(await screen.findByRole("button", { name: "Check the pages" }));
    expect(await screen.findByText("Opening the pages")).toBeTruthy();
    app.emit(actionTopic("r1"), line(7, "Cancellation requested"));
    expect(await screen.findByText(/Cancellation requested/)).toBeTruthy();
    app.emit(actionsTopic, next);
    app.emit(actionsTopic, action({ status: "cancelled" }));

    expect(await screen.findByText("Waiting for other tests")).toBeTruthy();
    expect(screen.queryByText(/Cancellation requested/)).toBeNull();
  });

  it("starts each of the checks that are ready to use with what it was told", async () => {
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: after(pagesRun(), {
          settings: { ...defaultSiteTestSettings, paths: ["/", "/contact"] },
        }),
        [`POST ${PATH}/runs`]: withStatus(409, { error: { code: "busy", message: "Not now." } }),
      }),
    );
    open();
    const launch = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Run a ready-made check" }));
      return within(await screen.findByRole("dialog", { name: "Run a ready-made check" }));
    };
    const pick = async (dialog: Awaited<ReturnType<typeof launch>>, label: string, name: string) => {
      fireEvent.keyDown(dialog.getByRole("combobox", { name: label }), { key: "Enter" });
      fireEvent.click(await screen.findByRole("option", { name }));
    };
    const write = (dialog: Awaited<ReturnType<typeof launch>>, label: string, value: string) =>
      fireEvent.change(dialog.getByLabelText(label), { target: { value } });
    const sent = async (count: number) => {
      await waitFor(() => expect(server.calls.filter(({ method }) => method === "POST")).toHaveLength(count));
      return server.calls.filter(({ method }) => method === "POST").at(-1)?.body;
    };

    const dialog = await launch();
    write(dialog, "Allowed before a choice", "Matomo\n cdn.example.com \n");
    fireEvent.click(dialog.getByRole("button", { name: "Run the check" }));
    expect(await sent(1)).toEqual({
      kind: "first-visit",
      paths: ["/", "/contact"],
      allow: ["Matomo", "cdn.example.com"],
    });

    await pick(dialog, "What to check", "Content policy");
    await pick(dialog, "Policy to look at", "Another one, to try");
    fireEvent.click(dialog.getByRole("button", { name: "Run the check" }));
    expect(await dialog.findByText("Fill this in.")).toBeTruthy();
    write(dialog, "Policy to try", "default-src 'self';\n  script-src 'self'");
    fireEvent.click(dialog.getByRole("button", { name: "Run the check" }));
    expect(await sent(2)).toEqual({
      kind: "content-policy",
      paths: ["/", "/contact"],
      policy: "default-src 'self'; script-src 'self'",
    });

    await pick(dialog, "What to check", "Sign-in with a code");
    fireEvent.click(dialog.getByRole("button", { name: "Run the check" }));
    expect(await dialog.findAllByText("Start with a slash, such as /contact.")).toHaveLength(2);
    write(dialog, "Sign-in page", "/login");
    write(dialog, "Page that only opens once signed in", "/account");
    write(dialog, "Account", "tester");
    write(dialog, "Password", "not a real one");
    write(dialog, "Authenticator key", "not a key!");
    fireEvent.click(dialog.getByRole("button", { name: "Run the check" }));
    expect(await dialog.findByText(/It has letters from A to Z and digits from 2 to 7/)).toBeTruthy();
    write(dialog, "Authenticator key", "JBSW Y3DP EHPK 3PXP");
    write(dialog, "Field for the code", "#otp");
    fireEvent.click(dialog.getByRole("button", { name: "Run the check" }));
    expect(await sent(3)).toEqual({
      kind: "sign-in",
      path: "/login",
      page: "/account",
      user: "tester",
      password: "not a real one",
      secret: "JBSW Y3DP EHPK 3PXP",
      fields: { code: "#otp" },
    });

    // What was typed goes away with the dialog.
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const again = await launch();
    await pick(again, "What to check", "Sign-in with a code");
    expect((again.getByLabelText("Password") as HTMLInputElement).value).toBe("");
  });

  it("says each point of a ready-made check once, with what was seen of it", async () => {
    const point = (device: string, overrides: Partial<NonNullable<TestEntry["ready"]>>, picture?: string) =>
      suiteTest({
        title: "A point",
        project: device,
        file: null,
        line: null,
        pictures: picture === undefined ? [] : [{ file: picture, name: "screen" }],
        ready: {
          ...{ code: "asked", outcome: "passed", reason: null, page: null, seen: [], more: 0 },
          ...overrides,
        },
      });
    const before: Partial<NonNullable<TestEntry["ready"]>> = {
      code: "nothing-sent-before",
      outcome: "failed",
      reason: "without-consent",
      seen: ["Tool: t.example.com/collect"],
      more: 2,
    };
    const run = pagesRun({
      kind: "suite",
      check: "first-visit",
      counts: { passed: 1, failed: 3, flaky: 0, skipped: 0 },
      warnings: 0,
      folder: null,
      tests: [
        point("desktop", before, "point-1.jpg"),
        point("phone", before, "point-2.jpg"),
        point("desktop", {}),
        point("phone", { outcome: "undone", reason: "no-banner" }),
      ],
    });
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: state(),
        [`POST ${PATH}/runs`]: action({ type: "service.ready-check" }),
        "GET /actions/r1": withLog(action({ type: "service.ready-check", status: "running" }), "Visiting\n"),
        [`GET ${PATH}/runs/r1/files/point-1.jpg`]: PICTURE,
        [`GET ${PATH}/runs/r1/files/point-2.jpg`]: PICTURE,
      }),
    );
    const app = open();
    fireEvent.click(await screen.findByRole("button", { name: "Run a ready-made check" }));
    fireEvent.click(await screen.findByRole("button", { name: "Run the check" }));
    expect(await screen.findByRole("region", { name: "Running a ready-made check" })).toBeTruthy();

    server.set({ [`GET ${PATH}`]: after(run) });
    app.emit(actionsTopic, action({ type: "service.ready-check", status: "failed", error: "1 point." }));

    expect(await screen.findByText("Some points don't hold, or could not be seen")).toBeTruthy();
    const shown = within(await screen.findByRole("region", { name: "First visit and cookies" }));
    expect(shown.getByText("1 doesn't hold · 1 could not be seen")).toBeTruthy();
    const list = within(shown.getByRole("list", { name: "Points" }));
    const sentBefore = "Before a choice, nothing is sent to a measurement tool";
    expect(list.getAllByText(sentBefore)).toHaveLength(1);
    expect(list.getAllByText("Tool: t.example.com/collect")).toHaveLength(1);
    expect(list.getByText("and 2 more")).toBeTruthy();
    expect(list.getByText(/No button to accept or refuse was found/)).toBeTruthy();
    expect(list.getByText(/on a phone only/)).toBeTruthy();
    expect(list.getByRole("img", { name: "Could not be seen" })).toBeTruthy();
    expect(await list.findByRole("button", { name: `Enlarge: ${sentBefore} on a phone` })).toBeTruthy();
    // The list of past runs says which check it was.
    expect(within(screen.getByRole("table")).getByText("First visit and cookies")).toBeTruthy();
  });

  it("does not say that pages have errors when the check itself was cut short", async () => {
    const cut = pagesRun({
      counts: { passed: 1, failed: 0, flaky: 0, skipped: 0 },
      warnings: 0,
      tests: [page("/", "desktop", "page-1.jpg")],
      errors: ["The browser closed while a page was open."],
    });
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: state(),
        [`POST ${PATH}/runs`]: action(),
        "GET /actions/r1": withLog(action({ status: "running" }), ""),
        [`GET ${PATH}/runs/r1/files/page-1.jpg`]: PICTURE,
      }),
    );
    const app = open();

    fireEvent.click(await screen.findByRole("button", { name: "Check the pages" }));
    await screen.findByRole("region", { name: "Checking the pages" });
    server.set({ [`GET ${PATH}`]: after(cut) });
    app.emit(actionsTopic, action({ status: "failed", error: "The check stopped before its end." }));

    expect(await screen.findByText("The tests stopped on an error")).toBeTruthy();
    expect(screen.getByText("The check stopped before its end")).toBeTruthy();
    const stopped = screen.getByRole("region", { name: "What stopped the check" });
    expect(within(stopped).getByText("The browser closed while a page was open.")).toBeTruthy();
    expect(screen.queryByText("1 page opened without a problem")).toBeNull();
  });

  it("gives the reason when a run left nothing", async () => {
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: state(),
        [`POST ${PATH}/runs`]: action(),
        "GET /actions/r1": withLog(action({ status: "running" }), ""),
      }),
    );
    const app = open();

    fireEvent.click(await screen.findByRole("button", { name: "Check the pages" }));
    await screen.findByRole("region", { name: "Checking the pages" });
    app.emit(actionsTopic, action({ status: "failed", error: "The browser could not be prepared." }));

    expect(await screen.findByText("The tests did not run")).toBeTruthy();
    expect(screen.getByText("The browser could not be prepared.")).toBeTruthy();
    expect(server.calls.filter((call) => call.method === "POST")).toHaveLength(1);
  });

  it("says why the panel would not start a run", async () => {
    installFakeServer(
      base({
        [`GET ${PATH}`]: state(),
        [`POST ${PATH}/runs`]: withStatus(409, { error: { code: "no_domain", message: "No domain." } }),
      }),
    );
    open();

    fireEvent.click(await screen.findByRole("button", { name: "Check the pages" }));
    expect(await screen.findByText(/This service has no domain, so there is no page to open/)).toBeTruthy();
  });

  it("shows a suite's failures first, with Playwright's words and the report", async () => {
    installFakeServer(
      base({
        [`GET ${PATH}`]: after(
          suiteRun({
            omitted: 3,
            notes: [{ code: "browser-missing", detail: "safari (webkit)" }],
            errors: ["Error: the setup failed"],
            simulated: true,
          }),
        ),
        [`GET ${PATH}/runs/r2/files/test-1.png`]: PICTURE,
      }),
    );
    open();

    const tests = within(await screen.findByRole("list", { name: "Tests" })).getAllByRole("listitem");
    expect(tests.map((test) => within(test).getByText(/›/).textContent)).toEqual([
      "Checkout › refuses an empty card",
      "Cart › is kept",
      "Checkout › pays",
    ]);
    expect(within(tests[0] as HTMLElement).getByText(/toBeVisible/)).toBeTruthy();
    expect(
      await within(tests[0] as HTMLElement).findByRole("button", {
        name: "Enlarge: Screenshot of “Checkout › refuses an empty card”",
      }),
    ).toBeTruthy();
    expect(within(tests[1] as HTMLElement).getByText(/passed on try 2/)).toBeTruthy();
    expect(within(tests[2] as HTMLElement).getByText("checkout.spec.ts:12 · 1.2 sec")).toBeTruthy();

    expect(screen.getByText(/safari \(webkit\)/)).toBeTruthy();
    expect(screen.getByText(/These results are made up/)).toBeTruthy();
    expect(screen.getByText("Error: the setup failed")).toBeTruthy();
    expect(screen.getByText(/3 more tests ran and are counted/)).toBeTruthy();
    const report = screen.getByRole("link", { name: /Download the report/ });
    expect(report.getAttribute("href")).toContain(`${PATH}/runs/r2/files/report.tar.gz`);
  });

  it("goes back to an earlier run, and returns to the latest", async () => {
    const earlier = suiteRun();
    const latest = pagesRun();
    installFakeServer(
      base({
        [`GET ${PATH}`]: state({ latest, runs: [headingOf(latest), headingOf(earlier)] }),
        [`GET ${PATH}/runs/r2`]: earlier,
      }),
    );
    open();

    await screen.findByRole("list", { name: "Pages" });
    const history = within(screen.getByRole("table"));
    expect(history.getAllByRole("row")).toHaveLength(3);
    const intoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    fireEvent.click(history.getByRole("button", { name: "Show" }));

    // The run that was picked is shown above the history: the page goes there, and so does the keyboard.
    expect(intoView).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(intoView.mock.contexts[0]);
    expect(await screen.findByRole("list", { name: "Tests" })).toBeTruthy();
    expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^Run of /);
    intoView.mockRestore();
    expect(screen.queryByRole("list", { name: "Pages" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back to the latest" }));
    expect(await screen.findByRole("list", { name: "Pages" })).toBeTruthy();
  });

  it("saves the pages to check, and offers those the site links to", async () => {
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: after(pagesRun()),
        [`PUT ${PATH}/settings`]: (body: unknown) => body,
      }),
    );
    open();

    const pages = (await screen.findByRole("textbox", { name: "Pages" })) as HTMLTextAreaElement;
    expect(pages.value).toBe("/");
    fireEvent.click(screen.getByRole("button", { name: "Add /contact" }));
    expect(pages.value).toBe("/\n/contact");
    expect(screen.queryByRole("button", { name: "Add /contact" })).toBeNull();

    fireEvent.change(pages, { target: { value: "/\ncontact" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/Start each page with a slash/)).toBeTruthy();
    expect(server.calls.some((call) => call.method === "PUT")).toBe(false);

    fireEvent.change(pages, { target: { value: "/\n\n /contact \n" } });
    fireEvent.click(screen.getByRole("switch", { name: "Check the pages after each deployment" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Settings saved")).toBeTruthy();
    expect(server.calls.find((call) => call.method === "PUT")?.body).toEqual({
      paths: ["/", "/contact"],
      suiteFolder: null,
      afterDeploy: true,
    });
    expect(pages.value).toBe("/\n/contact");
  });

  it("runs one of a box's own suites", async () => {
    const suite = action({ id: "r2", type: "service.tests-run" });
    const server = installFakeServer(
      base({
        [`GET ${SERVICE}`]: boxService,
        [`GET ${PATH}`]: state({
          hasWorkspace: true,
          settings: { ...defaultSiteTestSettings, suiteFolder: "tests/e2e" },
        }),
        [`GET ${PATH}/suites`]: {
          suites: [
            { folder: ".", config: "playwright.config.ts" },
            { folder: "tests/e2e", config: "playwright.config.mjs" },
          ],
        },
        [`POST ${PATH}/runs`]: suite,
        "GET /actions/r2": withLog({ ...suite, status: "running" }, ""),
      }),
    );
    const app = open("box");

    fireEvent.click(await screen.findByRole("button", { name: "Run the project's tests" }));
    const dialog = await screen.findByRole("dialog", { name: "Run the project's tests" });
    fireEvent.change(await within(dialog).findByRole("textbox", { name: /Only tests whose title/ }), {
      target: { value: " checkout " },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Run the tests" }));

    expect(await screen.findByRole("region", { name: "Running the project's tests" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(server.calls.find((call) => call.method === "POST")?.body).toEqual({
      kind: "suite",
      folder: "tests/e2e",
      address: "internal",
      grep: "checkout",
      trace: false,
    });

    server.set({
      [`GET ${PATH}`]: after(
        suiteRun({ status: "passed", counts: { passed: 1, failed: 0, flaky: 0, skipped: 0 } }),
        { hasWorkspace: true },
      ),
    });
    app.emit(actionsTopic, { ...suite, status: "succeeded" });
    expect(await screen.findByText("Every test passed")).toBeTruthy();
  });

  it("explains where a suite is looked for when a box has none", async () => {
    installFakeServer(
      base({
        [`GET ${SERVICE}`]: boxService,
        [`GET ${PATH}`]: state({ hasWorkspace: true }),
        [`GET ${PATH}/suites`]: { suites: [] },
      }),
    );
    open("box");

    fireEvent.click(await screen.findByRole("button", { name: "Run the project's tests" }));
    expect(await screen.findByText("No Playwright test in this workspace")).toBeTruthy();
  });

  it("gives an app the command that sends its project's tests", async () => {
    installFakeServer(base({ [`GET ${PATH}`]: state() }));
    open();

    expect(await screen.findByText("opsifier tests run shop/web --from ./tests")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Run the project's tests" })).toBeNull();
  });

  it("does not give it for a service that reaches the server", async () => {
    installFakeServer(base({ [`GET ${PATH}`]: state({ suiteUnavailable: "administrators_only" }) }));
    open();

    expect(await screen.findByText(/only an administrator can run programs beside it/)).toBeTruthy();
    expect(screen.queryByText(/opsifier tests run/)).toBeNull();
  });

  it("tells somebody out of its reach who it is for", async () => {
    installFakeServer(
      base({ [`GET ${PATH}`]: withStatus(403, { error: { code: "forbidden", message: "Not allowed." } }) }),
    );
    open();

    expect(await screen.findByText("Not open to your role")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("keeps both buttons still while a run is under way", async () => {
    installFakeServer(
      base({
        [`GET ${SERVICE}`]: { ...boxService, activeAction: { id: "r9", type: "service.tests-run" } },
        [`GET ${PATH}`]: after(pagesRun(), { hasWorkspace: true }),
        "GET /actions/r9": withLog(action({ id: "r9", type: "service.tests-run", status: "running" }), ""),
      }),
    );
    open("box");

    expect(await screen.findByRole("region", { name: "Running the project's tests" })).toBeTruthy();
    await waitFor(() => {
      for (const name of ["Check the pages", "Run the project's tests"]) {
        expect(screen.getByRole("button", { name }).getAttribute("aria-disabled")).toBe("true");
      }
    });
  });
});
