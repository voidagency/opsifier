// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type {
  ProjectWatch,
  SecurityOverview,
  WatchException,
  WatchFinding,
  WatchOpen,
  WatchResult,
  WatchSurvey,
} from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { installFakeServer, renderApp, resetApp, SIGNED_IN } from "../../testing/appHarness";
import { exceptionsCsv } from "./SecurityPage";

afterEach(resetApp);

const counts = (critical = 0, high = 0, medium = 0) => ({ critical, high, medium, low: 0, unknown: 0 });

const open = (overrides: Partial<WatchOpen> = {}): WatchOpen => ({
  counts: counts(),
  total: 0,
  newThisWeek: 0,
  oldestSince: null,
  excepted: 0,
  ...overrides,
});

const survey = (overrides: Partial<WatchSurvey> = {}): WatchSurvey => ({
  id: "v1",
  projectName: "shop",
  trigger: "schedule",
  status: "done",
  actionId: "a1",
  reason: null,
  startedAt: "2026-12-17T01:00:00.000Z",
  finishedAt: "2026-12-17T01:02:00.000Z",
  counts: counts(1, 2),
  new: 0,
  fixed: 0,
  targets: [
    { serviceName: "web", source: "image", status: "done", reason: null, actionId: "a2", resultId: "r1" },
  ],
  ...overrides,
});

const project = (overrides: Partial<ProjectWatch> = {}): ProjectWatch => ({
  projectName: "shop",
  watched: true,
  ephemeral: false,
  open: open({ counts: counts(1, 2), total: 3, newThisWeek: 1, oldestSince: "2026-11-02T01:00:00.000Z" }),
  lastSurvey: survey(),
  surveyedAt: "2026-12-17T01:00:00.000Z",
  nextAt: "2026-12-18T01:00:00.000Z",
  ...overrides,
});

const overview = (overrides: Partial<SecurityOverview> = {}): SecurityOverview => ({
  settings: { enabled: true, windowStart: 1, windowEnd: 5, alertSeverity: "high", retentionDays: 400 },
  open: open({ counts: counts(1, 2), total: 3, newThisWeek: 1, oldestSince: "2026-11-02T01:00:00.000Z" }),
  running: null,
  heldBack: null,
  projects: [
    project(),
    project({ projectName: "blog", open: open(), lastSurvey: null, surveyedAt: null, nextAt: null }),
  ],
  ...overrides,
});

const exception = (overrides: Partial<WatchException> = {}): WatchException => ({
  advisory: "CVE-2026-0001",
  packageName: "openssl",
  installedVersion: "3.0.1",
  location: "",
  id: "x1",
  projectName: "shop",
  serviceName: "web",
  source: "image",
  key: "k1",
  kind: "accepted_risk",
  reason: "Not reachable from outside",
  author: "admin@example.com",
  createdAt: "2026-12-10T09:00:00.000Z",
  endsAt: "2027-03-10T23:59:59.999Z",
  endedAt: null,
  active: true,
  ...overrides,
});

const projects = {
  projects: [
    { name: "shop", createdAt: "2026-01-01T00:00:00.000Z", services: [] },
    { name: "blog", createdAt: "2026-01-01T00:00:00.000Z", services: [] },
  ],
};

describe("the Security page", () => {
  it("shows what is open, the projects never surveyed, and starts a survey", async () => {
    const server = installFakeServer({
      "GET /projects": projects,
      "GET /security": overview(),
      "GET /security/exceptions": { items: [exception()] },
      "POST /projects/shop/security/surveys": {
        survey: survey({ status: "running" }),
        action: {
          id: "a3",
          type: "security.survey",
          title: "Survey shop for vulnerabilities",
          status: "queued",
          phase: null,
          projectName: "shop",
          serviceName: null,
          createdAt: "2026-12-18T10:00:00.000Z",
          startedAt: null,
          finishedAt: null,
          error: null,
          hasLog: false,
          actorEmail: "admin@example.com",
          origin: "session",
          originDetail: null,
        },
      },
    });
    renderApp("/security");

    expect(await screen.findByRole("heading", { name: "Security", level: 1 })).toBeTruthy();
    expect(await screen.findByText(/Every night between 01:00 and 05:00 UTC/)).toBeTruthy();
    const totals = screen.getByText("Never surveyed").closest("div");
    expect(totals?.textContent).toContain("1");
    expect(totals?.textContent).toContain("blog");

    const table = screen.getByRole("table", { name: "Projects" });
    const shop = within(table).getByRole("link", { name: "shop" }).closest("tr");
    expect(shop).toBeTruthy();
    fireEvent.click(within(shop as HTMLElement).getByRole("button", { name: "Survey now" }));
    await waitFor(() =>
      expect(
        server.calls.some(
          (call) => call.method === "POST" && call.path === "/projects/shop/security/surveys",
        ),
      ).toBe(true),
    );
    const blog = within(table).getByRole("link", { name: "blog" }).closest("tr");
    expect(within(blog as HTMLElement).getByText("Never")).toBeTruthy();

    // The exceptions in force, each with its reason.
    expect(await screen.findByText("Not reachable from outside")).toBeTruthy();
  });

  it("does not let a project nobody read look like a clean one", async () => {
    const service = (
      serviceName: string,
      state: "read" | "never" | "left_out" | "unknown",
      node?: string,
    ) => ({
      serviceName,
      node: node ?? null,
      source: "image" as const,
      state,
      readAt: state === "read" ? "2026-12-17T01:00:00.000Z" : null,
      reason: null,
    });
    const target = { serviceName: "web", source: "image", actionId: null, resultId: null } as const;
    installFakeServer({
      "GET /projects": projects,
      "GET /security": overview({
        projects: [
          project({
            services: [
              service("api", "never", "front"),
              service("db", "read"),
              service("files", "left_out"),
              service("web", "unknown", "front"),
            ],
          }),
          project({
            projectName: "blog",
            open: open(),
            lastSurvey: survey({ targets: [{ ...target, status: "skipped", reason: "It has none." }] }),
            services: [service("web", "left_out")],
          }),
          project({
            projectName: "spread",
            services: [service("api", "never", "front"), service("web", "never")],
          }),
          project({ projectName: "older", open: open() }),
        ],
        silent: { count: 1, names: ["front"] },
      }),
      "GET /security/exceptions": { items: [] },
    });
    renderApp("/security");

    expect(await screen.findByText("front did not answer: what it found is missing here.")).toBeTruthy();
    const row = (name: string) =>
      within(screen.getByRole("table", { name: "Projects" }))
        .getByRole("link", { name })
        .closest("tr")?.textContent;
    expect(row("shop")).toContain("1 of 3");
    expect(row("shop")).toContain("Not read on front: api, web");
    expect(row("spread")).toContain("Not read: api (front), web");
    expect(row("blog")).toContain("Nothing to read");
    expect(row("blog")).not.toContain("Done");
    // A panel that does not say which services were read makes no claim about them.
    expect(row("older")).toContain("--");
  });

  it("leaves a project out of the nightly survey, and saves the settings", async () => {
    const server = installFakeServer({
      "GET /projects": projects,
      "GET /security": overview(),
      "GET /security/exceptions": { items: [] },
      "PUT /security/projects/shop": project({ watched: false, nextAt: null }),
      "PUT /security/settings": overview(),
    });
    renderApp("/security");

    fireEvent.click(await screen.findByRole("switch", { name: "Survey shop every night" }));
    await waitFor(() => {
      const call = server.calls.find(
        (entry) => entry.method === "PUT" && entry.path === "/security/projects/shop",
      );
      expect(call?.body).toEqual({ watched: false });
    });

    const retention = screen.getByLabelText(/Keep results/);
    fireEvent.change(retention, { target: { value: "10" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Between 30 and 3650 days.")).toBeTruthy();
    expect(server.calls.some((call) => call.path === "/security/settings")).toBe(false);

    fireEvent.change(retention, { target: { value: "500" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      const call = server.calls.find(
        (entry) => entry.method === "PUT" && entry.path === "/security/settings",
      );
      expect(call?.body).toEqual({
        enabled: true,
        windowStart: 1,
        windowEnd: 5,
        alertSeverity: "high",
        retentionDays: 500,
      });
    });
  });

  it("says which servers the watch leaves alone, and has it look at one", async () => {
    let nodes = [
      { name: "back", watched: true },
      { name: "front", watched: false },
    ];
    const server = installFakeServer({
      "GET /projects": projects,
      "GET /security": () => overview({ nodes }),
      "GET /security/exceptions": { items: [] },
      "PUT /security/nodes/front": () => {
        nodes = nodes.map(({ name }) => ({ name, watched: true }));
        return overview({ nodes });
      },
    });
    renderApp("/security");

    const notice = /does not look at the services of front\./;
    expect(await screen.findByText(notice)).toBeTruthy();
    const choice = (node: string) => screen.getByRole("switch", { name: `Look at the services of ${node}` });
    expect(choice("back").getAttribute("aria-checked")).toBe("true");
    fireEvent.click(choice("front"));
    await waitFor(() =>
      expect(server.calls.find(({ method }) => method === "PUT")).toMatchObject({
        path: "/security/nodes/front",
        body: { watched: true },
      }),
    );
    await waitFor(() => expect(screen.queryByText(notice)).toBeNull());
  });

  it("has no other server to speak of on a panel that is alone", async () => {
    installFakeServer({
      "GET /projects": projects,
      "GET /security": overview({ nodes: [] }),
      "GET /security/exceptions": { items: [] },
    });
    renderApp("/security");
    expect(await screen.findByRole("heading", { name: "Exceptions" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Other servers" })).toBeNull();
  });

  it("is kept for administrators", async () => {
    installFakeServer({
      "GET /auth/session": { ...SIGNED_IN, user: { ...SIGNED_IN.user, role: "member", hostAdmin: false } },
      "GET /projects": projects,
    });
    renderApp("/security");
    expect(await screen.findByText("For administrators")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Security" })).toBeNull();
  });
});

describe("an export of the exceptions", () => {
  it("keeps what people wrote as text, formulas included", () => {
    const csv = exceptionsCsv([exception({ reason: '=HYPERLINK("x") said "no"' })]);
    const [header, row] = csv.trim().split("\r\n");
    expect(header).toContain("advisory,package,installed_version");
    expect(row).toContain(`"'=HYPERLINK(""x"") said ""no"""`);
    expect(row).toContain('"CVE-2026-0001"');
  });
});

const SERVICE = "/projects/shop/services/web";

const result = (overrides: Partial<WatchResult> = {}): WatchResult => ({
  id: "r2",
  projectName: "shop",
  serviceName: "web",
  source: "image",
  surveyId: "v1",
  actionId: "a2",
  imageId: "sha256:1111",
  databaseUpdatedAt: "2026-12-17T00:00:00.000Z",
  counts: counts(0, 1),
  total: 1,
  new: 1,
  fixed: 1,
  unchanged: 0,
  partial: false,
  fingerprint: "f2",
  at: "2026-12-17T01:01:00.000Z",
  ...overrides,
});

const watchFinding = (overrides: Partial<WatchFinding> = {}): WatchFinding => ({
  advisory: "CVE-2026-0009",
  packageName: "curl",
  installedVersion: "7.88.0",
  location: "",
  key: "k9",
  source: "image",
  severity: "high",
  fixedVersion: "8.0.0",
  title: null,
  url: null,
  firstSeenAt: "2026-12-17T01:01:00.000Z",
  goneAt: null,
  exception: null,
  ...overrides,
});

const tabRoutes = (extra: Record<string, unknown> = {}) => ({
  "GET /projects": projects,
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
    source: { type: "image", image: "traefik/whoami:v1.10", username: null, hasPassword: false },
    notes: "",
    notesHidden: false,
    stopped: false,
    primaryUrl: null,
    pendingChanges: false,
    answering: null,
  },
  [`GET ${SERVICE}/vulnerabilities`]: {
    unavailable: null,
    runningImageId: "sha256:1111",
    latest: null,
    scans: [],
    database: { repository: "mirror.gcr.io/aquasec/trivy-db:2", downloadedAt: null },
  },
  "GET /projects/shop/security": project(),
  [`GET ${SERVICE}/vulnerabilities/diff`]: {
    from: result({ id: "r1", at: "2026-12-16T01:01:00.000Z" }),
    to: result(),
    new: [watchFinding()],
    fixed: [
      watchFinding({
        advisory: "CVE-2026-0002",
        packageName: "zlib",
        key: "k2",
        goneAt: "2026-12-17T01:01:00.000Z",
      }),
    ],
    unchanged: 0,
  },
  [`GET ${SERVICE}/vulnerabilities/exceptions`]: { items: [] },
  [`POST ${SERVICE}/vulnerabilities/exceptions`]: {
    __status: 201,
    body: { items: [exception({ advisory: "CVE-2026-0009" })] },
  },
  ...extra,
});

describe("the watch in the Vulnerabilities tab", () => {
  it("lists what is new since the last survey and accepts the risk of one", async () => {
    const server = installFakeServer(tabRoutes());
    renderApp(`${SERVICE.replace("/services/", "/app/")}/vulnerabilities`);

    expect(await screen.findByText("New since the last survey")).toBeTruthy();
    expect(await screen.findByText(/1 new, 1 fixed since the result of/)).toBeTruthy();
    expect(screen.getByText(/No longer found: CVE-2026-0002 \(zlib\)/)).toBeTruthy();
    expect(screen.getByText(/Last survey of the project: Done/)).toBeTruthy();

    const table = screen.getByRole("table", { name: "New since the last survey" });
    fireEvent.click(within(table).getByRole("button", { name: "Accept the risk" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Accept the risk" }));
    expect(await within(dialog).findByText("Say why it is left out.")).toBeTruthy();

    fireEvent.change(within(dialog).getByLabelText("Reason"), {
      target: { value: "Only reached from inside" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Accept the risk" }));
    await waitFor(() => {
      const call = server.calls.find(
        (entry) => entry.method === "POST" && entry.path === `${SERVICE}/vulnerabilities/exceptions`,
      );
      expect(call?.body).toMatchObject({
        advisory: "CVE-2026-0009",
        packageName: "curl",
        installedVersion: "7.88.0",
        kind: "accepted_risk",
        reason: "Only reached from inside",
      });
      expect((call?.body as { endsAt?: string } | undefined)?.endsAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });
  });

  it("lets a viewer of the project read the watch, not act on it", async () => {
    installFakeServer(
      tabRoutes({
        "GET /auth/session": {
          status: "signed-in",
          user: { id: "u2", email: "member@example.com", role: "member", twoFactorEnabled: false },
        },
        "GET /auth/identity": {
          user: { id: "u2", email: "member@example.com", role: "member" },
          credential: { kind: "session" },
          projects: [{ name: "shop", role: "viewer" }],
          allProjects: null,
          operations: [],
        },
      }),
    );
    renderApp(`${SERVICE.replace("/services/", "/app/")}/vulnerabilities`);

    const table = await screen.findByRole("table", { name: "New since the last survey" });
    expect(within(table).getByText("CVE-2026-0009")).toBeTruthy();
    await waitFor(() => expect(within(table).queryByRole("button", { name: "Accept the risk" })).toBeNull());
    const survey = screen.getByRole("button", { name: "Survey again" });
    expect(survey.getAttribute("aria-disabled")).toBe("true");
  });
});
