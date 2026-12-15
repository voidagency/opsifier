// @vitest-environment jsdom
import "../../../../testing/browser-stubs";
import {
  type ActionEntry,
  actionsTopic,
  type ImageScanWithFindings,
  type ServiceVulnerabilities,
  type VulnerabilityFinding,
} from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeRoute, installFakeServer, renderApp, resetApp } from "../../../../testing/appHarness";

afterEach(resetApp);

const SERVICE = "/projects/shop/services/web";
const PATH = `${SERVICE}/vulnerabilities`;
const RUNNING = "sha256:1111111111111111111111111111111111111111111111111111111111111111";
const OLDER = "sha256:2222222222222222222222222222222222222222222222222222222222222222";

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
  source: { type: "image", image: "traefik/whoami:v1.10", username: null, hasPassword: false },
  notes: "",
  notesHidden: false,
  stopped: false,
  primaryUrl: null,
  pendingChanges: false,
  answering: null,
};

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
  ...extra,
});

const finding = (overrides: Partial<VulnerabilityFinding>): VulnerabilityFinding => ({
  id: "CVE-2026-0001",
  severity: "high",
  packageName: "openssl",
  packagePath: null,
  installedVersion: "3.0.1",
  fixedVersion: "3.0.9",
  status: "fixed",
  title: "A flaw in the handshake",
  url: "https://avd.example.test/CVE-2026-0001",
  score: 7.5,
  target: "debian 12.8",
  kind: "os",
  type: "debian",
  publishedAt: "2026-02-01T00:00:00.000Z",
  ...overrides,
});

const FINDINGS = [
  finding({ id: "CVE-2026-0003", severity: "critical", packageName: "zlib", score: 9.8 }),
  finding({ id: "CVE-2026-0001" }),
  finding({
    id: "GHSA-aaaa-bbbb-cccc",
    severity: "medium",
    packageName: "lodash",
    packagePath: "app/node_modules/lodash/package.json",
    installedVersion: "4.17.15",
    fixedVersion: null,
    status: "affected",
    kind: "library",
    type: "npm",
    score: 5.3,
    title: "Prototype pollution",
  }),
];

const scan = (overrides: Partial<ImageScanWithFindings> = {}): ImageScanWithFindings => ({
  id: "s1",
  actionId: "s1",
  imageId: RUNNING,
  image: "traefik/whoami:v1.10",
  scannedAt: "2026-12-08T10:00:00.000Z",
  scannerVersion: "0.77.0",
  databaseUpdatedAt: "2026-12-08T06:00:00.000Z",
  os: { family: "debian", name: "12.8", endOfLife: false },
  javaSkipped: false,
  simulated: false,
  summary: { total: 3, bySeverity: { critical: 1, high: 1, medium: 1, low: 0, unknown: 0 }, fixable: 2 },
  omitted: 0,
  findings: FINDINGS,
  ...overrides,
});

const headingOf = ({ findings: _, ...heading }: ImageScanWithFindings) => heading;

const state = (overrides: Partial<ServiceVulnerabilities> = {}): ServiceVulnerabilities => ({
  unavailable: null,
  runningImageId: RUNNING,
  latest: null,
  scans: [],
  database: { repository: "mirror.gcr.io/aquasec/trivy-db:2", downloadedAt: null },
  ...overrides,
});

const scanAction = (overrides: Partial<ActionEntry> = {}): ActionEntry => ({
  id: "s1",
  type: "service.scan",
  title: "Scan shop/web for vulnerabilities",
  status: "queued",
  phase: null,
  projectName: "shop",
  serviceName: "web",
  createdAt: "2026-12-08T10:00:00.000Z",
  startedAt: null,
  finishedAt: null,
  error: null,
  hasLog: true,
  actorEmail: "admin@example.com",
  origin: "session",
  originDetail: null,
  ...overrides,
});

const rows = () =>
  within(screen.getByRole("table", { name: "Findings" }))
    .getAllByRole("row")
    .slice(1);

describe("the vulnerabilities tab", () => {
  it("asks for a first deployment before anything can be scanned", async () => {
    installFakeServer(
      base({ [`GET ${PATH}`]: state({ unavailable: "not_deployed", runningImageId: null }) }),
    );
    renderApp("/projects/shop/app/web/vulnerabilities");

    expect(await screen.findByText("Nothing to scan yet")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Scan the image" })).toBeNull();
  });

  it("starts a scan, follows its output, then shows what it found", async () => {
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: state(),
        [`POST ${PATH}`]: scanAction(),
        "GET /actions/s1": {
          ...scanAction({ status: "running", phase: "scan-database" }),
          log: "Downloading the vulnerability database.\n",
          logTruncated: false,
          logSeq: 1,
        },
      }),
    );
    const app = renderApp("/projects/shop/app/web/vulnerabilities");

    expect(await screen.findByText("No scan yet")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Scan the image" }));

    const live = await screen.findByRole("region", { name: "Scanning the image" });
    expect(await within(live).findByText("Downloading the vulnerability database.")).toBeTruthy();
    expect(server.calls.some((call) => call.method === "POST" && call.path === PATH)).toBe(true);

    app.emit(actionsTopic, scanAction({ status: "running", phase: "scan" }));
    expect(await within(live).findByText("Looking for vulnerabilities")).toBeTruthy();

    const done = scan();
    server.set({
      [`GET ${PATH}`]: state({
        latest: done,
        scans: [headingOf(done)],
        database: {
          repository: "mirror.gcr.io/aquasec/trivy-db:2",
          downloadedAt: "2026-12-08T10:00:00.000Z",
        },
      }),
    });
    app.emit(actionsTopic, scanAction({ status: "succeeded", phase: "scan" }));

    expect(await screen.findByText("Scan finished")).toBeTruthy();
    expect(await screen.findByRole("link", { name: /CVE-2026-0003/ })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Scanning the image" })).toBeNull();
    expect(screen.getByText("2 findings have a fixed version.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Scan again" })).toBeTruthy();
  });

  it("narrows the list by severity, by fix and by search", async () => {
    installFakeServer(base({ [`GET ${PATH}`]: state({ latest: scan(), scans: [headingOf(scan())] }) }));
    renderApp("/projects/shop/app/web/vulnerabilities");

    await screen.findByRole("link", { name: /CVE-2026-0003/ });
    expect(rows()).toHaveLength(3);

    const tiles = within(screen.getByRole("group", { name: "Findings by severity" }));
    fireEvent.click(tiles.getByRole("button", { name: /Critical/ }));
    expect(rows()).toHaveLength(1);
    expect(within(rows()[0] as HTMLElement).getByText("zlib")).toBeTruthy();
    fireEvent.click(tiles.getByRole("button", { name: /Critical/ }));
    expect(rows()).toHaveLength(3);
    expect((tiles.getByRole("button", { name: /Low/ }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("checkbox", { name: "Only those with a fix" }));
    expect(rows()).toHaveLength(2);
    expect(screen.queryByText("lodash")).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Only those with a fix" }));

    fireEvent.click(screen.getByRole("button", { name: "Libraries" }));
    expect(rows()).toHaveLength(1);
    expect(screen.getByText("No fix yet")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "All" }));

    fireEvent.change(screen.getByRole("searchbox", { name: "Search an identifier or a package" }), {
      target: { value: "nothing-like-this" },
    });
    expect(screen.getByText("No finding matches these filters.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear the filters" }));
    expect(rows()).toHaveLength(3);
  });

  it("lets a long version break after each plus sign, and keeps it whole to copy", async () => {
    const installedVersion = "2.12.7+dfsg+really2.9.14-2.1+deb13u3";
    const debian = scan({ findings: [finding({ installedVersion, fixedVersion: "2.12.8" })] });
    installFakeServer(base({ [`GET ${PATH}`]: state({ latest: debian, scans: [headingOf(debian)] }) }));
    renderApp("/projects/shop/app/web/vulnerabilities");

    await screen.findByRole("link", { name: /CVE-2026-0001/ });
    const cell = within(rows()[0] as HTMLElement).getByRole("cell", { name: installedVersion });
    expect(cell.textContent).toBe(installedVersion);
    expect(cell.innerHTML).toBe("2.12.7+<wbr>dfsg+<wbr>really2.9.14-2.1+<wbr>deb13u3");
    expect(within(rows()[0] as HTMLElement).getByRole("cell", { name: "2.12.8" }).innerHTML).toBe("2.12.8");
  });

  it("says when the scan is about another image, an unsupported system or made-up findings", async () => {
    const old = scan({
      imageId: OLDER,
      os: { family: "alpine", name: "3.10.9", endOfLife: true },
      simulated: true,
      javaSkipped: true,
    });
    installFakeServer(base({ [`GET ${PATH}`]: state({ latest: old, scans: [headingOf(old)] }) }));
    renderApp("/projects/shop/app/web/vulnerabilities");

    expect(await screen.findByText(/now runs another image than the one this scan read/)).toBeTruthy();
    expect(screen.getByText(/Alpine 3.10.9 has reached its end of life/)).toBeTruthy();
    expect(screen.getByText(/These findings are made up/)).toBeTruthy();
    expect(screen.getByText(/Java archives in this image were not read/)).toBeTruthy();
  });

  it("says plainly when nothing was found", async () => {
    const clean = scan({
      summary: { total: 0, bySeverity: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 }, fixable: 0 },
      findings: [],
    });
    installFakeServer(base({ [`GET ${PATH}`]: state({ latest: clean, scans: [headingOf(clean)] }) }));
    renderApp("/projects/shop/app/web/vulnerabilities");

    expect(await screen.findByText("No known vulnerabilities")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Findings by severity" })).toBeNull();
  });

  it("opens an earlier scan from the history, then comes back to the latest", async () => {
    const latest = scan();
    const earlier = scan({
      id: "s0",
      actionId: "s0",
      imageId: OLDER,
      scannedAt: "2026-12-01T10:00:00.000Z",
      summary: { total: 1, bySeverity: { critical: 0, high: 0, medium: 0, low: 1, unknown: 0 }, fixable: 1 },
      findings: [finding({ id: "CVE-2025-0042", severity: "low", packageName: "bash", score: 3.1 })],
    });
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: state({ latest, scans: [headingOf(latest), headingOf(earlier)] }),
        [`GET ${PATH}/s0`]: earlier,
      }),
    );
    renderApp("/projects/shop/app/web/vulnerabilities");

    await screen.findByRole("link", { name: /CVE-2026-0003/ });
    const history = screen.getByRole("heading", { name: "Scan history" }).closest("section") as HTMLElement;
    expect(within(history).getByText("1 critical")).toBeTruthy();
    expect(within(history).getByText("1 low")).toBeTruthy();
    fireEvent.click(within(history).getByRole("button", { name: "Show" }));

    expect(await screen.findByRole("link", { name: /CVE-2025-0042/ })).toBeTruthy();
    expect(screen.getByText(/not the latest/)).toBeTruthy();
    expect(server.calls.some((call) => call.path === `${PATH}/s0`)).toBe(true);
    // An earlier scan is about the image of its day: no warning that the service moved on.
    expect(screen.queryByText(/now runs another image/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Back to the latest scan" }));
    expect(await screen.findByRole("link", { name: /CVE-2026-0003/ })).toBeTruthy();
  });

  it("will not start a second scan while one runs", async () => {
    installFakeServer(
      base({
        [`GET ${SERVICE}`]: { ...service, activeAction: { id: "s9", type: "service.scan" } },
        [`GET ${PATH}`]: state({ latest: scan(), scans: [headingOf(scan())] }),
        "GET /actions/s9": {
          ...scanAction({ id: "s9", status: "running", phase: "scan-export" }),
          log: "",
          logTruncated: false,
          logSeq: 0,
        },
      }),
    );
    renderApp("/projects/shop/app/web/vulnerabilities");

    const live = await screen.findByRole("region", { name: "Scanning the image" });
    expect(await within(live).findByText("Reading the image")).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Scan again" }).getAttribute("aria-disabled")).toBe("true"),
    );
  });
});
