// @vitest-environment jsdom
import "../../../../testing/browser-stubs";
import {
  type ActionEntry,
  actionsTopic,
  defaultSiteTestSettings,
  type LoadCheck,
  type LoadStep,
  type ServiceLoadChecks,
} from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeRoute,
  installFakeServer,
  renderApp,
  resetApp,
  withStatus,
} from "../../../../testing/appHarness";

afterEach(resetApp);

const SERVICE = "/projects/shop/services/web";
const PATH = `${SERVICE}/load-checks`;

const step = (copies: number, more: Partial<LoadStep> = {}): LoadStep => ({
  copies,
  requests: 400,
  failed: 0,
  perSecond: 20.25 * copies,
  p50Ms: 180,
  p95Ms: 420 / copies,
  p99Ms: 1500,
  memoryBytes: 300 * 1024 ** 2 * copies,
  cores: 0.9 * copies,
  serverPercent: 30,
  ended: 0,
  endReason: null,
  failures: [],
  pages: [
    { path: "/", requests: 200, failed: 0, p50Ms: 150, p95Ms: 300 },
    { path: "/contact", requests: 200, failed: 0, p50Ms: 200, p95Ms: null },
  ],
  ...more,
});

const check = (more: Partial<LoadCheck> = {}): LoadCheck => ({
  id: "m1",
  status: "done",
  startedAt: "2027-01-02T10:00:00.000Z",
  durationMs: 90_000,
  visitors: 10,
  seconds: 20,
  copies: [1, 2],
  uncached: false,
  paths: ["/", "/contact"],
  steps: [step(1), step(2)],
  stops: [
    {
      copies: 1,
      requests: 90,
      failed: 34,
      failures: [
        { what: "502", count: 30 },
        { what: "cut", count: 4 },
      ],
      awayMs: 6200,
      backMs: 6400,
    },
    { copies: 2, requests: 120, failed: 0, failures: [], awayMs: 0, backMs: null },
  ],
  notes: [],
  simulated: false,
  ...more,
});

const state = (more: Partial<ServiceLoadChecks> = {}): ServiceLoadChecks => ({
  unavailable: null,
  fixedPort: false,
  copies: 1,
  limits: { cpus: null, memoryMb: null },
  paths: ["/", "/contact"],
  checks: [],
  ...more,
});

const action = (more: Partial<ActionEntry> = {}): ActionEntry => ({
  id: "m1",
  type: "service.load-check",
  title: "Measure shop/web under load",
  status: "running",
  phase: null,
  projectName: "shop",
  serviceName: "web",
  createdAt: "2027-01-02T10:00:00.000Z",
  startedAt: null,
  finishedAt: null,
  error: null,
  hasLog: true,
  actorEmail: "admin@example.com",
  origin: "session",
  originDetail: null,
  ...more,
});

const routes = (extra: FakeRoute = {}): FakeRoute => ({
  "GET /projects": { projects: [{ name: "shop", createdAt: "2026-01-01T00:00:00.000Z", services: [] }] },
  [`GET ${SERVICE}`]: {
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
    primaryUrl: "https://shop.example.test",
    pendingChanges: false,
    answering: null,
  },
  [`GET ${SERVICE}/metrics`]: {
    cpuPercent: 0,
    memoryUsedBytes: 0,
    networkRxBytes: 0,
    networkTxBytes: 0,
    readAt: null,
  },
  [`GET ${SERVICE}/tests`]: {
    pagesUnavailable: null,
    suiteUnavailable: null,
    hasWorkspace: false,
    address: "https://shop.example.test",
    settings: defaultSiteTestSettings,
    latest: null,
    runs: [],
  },
  ...extra,
});

const open = () => renderApp("/projects/shop/app/web/tests");
const rowsOf = (name: string) =>
  within(screen.getByRole("table", { name }))
    .getAllByRole("row")
    .slice(1)
    .map((row) =>
      within(row)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    );

describe("an app under load", () => {
  it("compares one copy and two, and says what visitors saw of each that ended", async () => {
    installFakeServer(routes({ [`GET ${PATH}`]: state({ checks: [check()] }) }));
    open();
    expect(await screen.findByText(/10 visitors for 20 seconds each time\.$/)).toBeTruthy();
    expect(rowsOf("Under load")).toEqual([
      ["1 copy", "20.3", "180 ms", "420 ms", "1.5 sec", "0 of 400", "300 MB", "0.9"],
      ["2 copies", "40.5", "180 ms", "210 ms", "1.5 sec", "0 of 400", "600 MB", "1.8"],
    ]);
    expect(rowsOf("When a copy ends at once")).toEqual([
      ["1 copy", "6.2 sec", "34 of 90", "6.4 sec"],
      ["2 copies", "Never", "0 of 120", "Not in time"],
    ]);
    expect(rowsOf("Page by page, 95 in 100 within")).toEqual([
      ["/", "300 ms", "300 ms"],
      ["/contact", "–", "–"],
    ]);
    expect(screen.getByText("With 1 copy, in place of a page: 502 (30), connection cut (4).")).toBeTruthy();
  });

  it("says what to know before reading the figures", async () => {
    const steps = [
      step(1, { ended: 2, endReason: "memory_limit" }),
      step(2, { ended: 1, endReason: "error" }),
    ];
    const shown = check({ steps, notes: ["server-full"], uncached: true, status: "failed" });
    installFakeServer(routes({ [`GET ${PATH}`]: state({ checks: [shown] }) }));
    open();
    expect(
      await screen.findByText("With 1 copy, 2 copies ended under load: it used all the memory it may."),
    ).toBeTruthy();
    expect(
      screen.getByText("With 2 copies, 1 copy ended under load: the service's logs may say why."),
    ).toBeTruthy();
    expect(screen.getByText(/^The server had no processor left/)).toBeTruthy();
    expect(screen.getByText(/^Each request had an address of its own/)).toBeTruthy();
    expect(screen.getByText(/^This measure did not go to its end/)).toBeTruthy();
  });

  it("starts one once the service's name is typed, with what was chosen", async () => {
    const server = installFakeServer(
      routes({
        [`GET ${PATH}`]: state(),
        [`POST ${PATH}`]: action(),
        "GET /actions/m1": { ...action(), log: "", logTruncated: false, logSeq: 1 },
      }),
    );
    const app = open();
    expect(await screen.findByText(/^Never measured yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Measure under load" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Measure under load" }));
    const type = (name: string, value: string) =>
      fireEvent.change(dialog.getByLabelText(name), { target: { value } });
    const submit = () => fireEvent.click(dialog.getByRole("button", { name: "Measure under load" }));

    type("Visitors at once", "0");
    type("Seconds", "");
    type("Copies in turn", "1, two");
    submit();
    expect(await dialog.findByText("A whole number from 1 to 200.")).toBeTruthy();
    expect(dialog.getByText("A whole number from 5 to 120.")).toBeTruthy();
    expect(dialog.getByText("At most 4 numbers between commas, each from 1 to 5.")).toBeTruthy();
    expect(dialog.getByText("Type web.")).toBeTruthy();
    expect(server.calls.some(({ method }) => method === "POST")).toBe(false);

    type("Visitors at once", "25");
    type("Seconds", "30");
    type("Copies in turn", "1,2,2,1");
    type("Type web to confirm", "web");
    fireEvent.click(dialog.getByRole("switch", { name: "Ask past the caches" }));
    submit();
    expect(await screen.findByRole("region", { name: "Measuring under load" })).toBeTruthy();
    expect(server.calls.find(({ method, path }) => method === "POST" && path === PATH)?.body).toEqual({
      paths: ["/", "/contact"],
      visitors: 25,
      seconds: 30,
      copies: [1, 2, 2, 1],
      stop: true,
      uncached: true,
      confirm: "web",
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    server.set({ [`GET ${PATH}`]: state({ checks: [check()] }) });
    app.emit(actionsTopic, action({ status: "succeeded" }));
    expect(await screen.findByText("The measure is over")).toBeTruthy();
    expect(await screen.findByRole("table", { name: "Under load" })).toBeTruthy();
  });

  it("keeps the dialog open with the reason, when the panel refuses", async () => {
    installFakeServer(
      routes({
        [`GET ${PATH}`]: state({ fixedPort: true }),
        [`POST ${PATH}`]: withStatus(409, { error: { code: "seen", message: "Not on this service." } }),
      }),
    );
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Measure under load" }));
    const dialog = within(await screen.findByRole("dialog"));
    const copies = dialog.getByLabelText<HTMLInputElement>("Copies in turn");
    expect([copies.value, copies.disabled]).toEqual(["1", true]);
    fireEvent.change(dialog.getByLabelText("Type web to confirm"), { target: { value: "web" } });
    fireEvent.click(dialog.getByRole("button", { name: "Measure under load" }));
    expect(await dialog.findByRole("alert")).toBeTruthy();
  });

  it("shows an earlier one, to compare", async () => {
    const earlier = check({ id: "m0", startedAt: "2027-01-01T10:00:00.000Z", visitors: 50 });
    installFakeServer(routes({ [`GET ${PATH}`]: state({ checks: [check(), earlier] }) }));
    open();
    expect(await screen.findByText(/10 visitors for/)).toBeTruthy();
    fireEvent.click(screen.getByRole("combobox", { name: "Measure" }));
    fireEvent.click((await screen.findAllByRole("option"))[1] as HTMLElement);
    expect(await screen.findByText(/50 visitors for/)).toBeTruthy();
  });

  it("says why an app can't be measured, and nothing for what has no pages", async () => {
    installFakeServer(routes({ [`GET ${PATH}`]: state({ unavailable: "in_production" }) }));
    open();
    expect((await screen.findAllByText(/^People depend on this service/)).length).toBeGreaterThan(0);
    const button = screen.getByRole("button", { name: "Measure under load" });
    expect(button.getAttribute("aria-disabled") ?? button.getAttribute("disabled")).not.toBeNull();
    resetApp();

    installFakeServer(routes({ [`GET ${PATH}`]: state({ unavailable: "not_supported" }) }));
    open();
    expect(await screen.findByText("What to check")).toBeTruthy();
    expect(screen.queryByText("Under load")).toBeNull();
  });
});
