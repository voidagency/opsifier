// @vitest-environment jsdom
import "../../../../testing/browser-stubs";
import type { DomainEntry, ListeningPort, ServiceDetail } from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { installFakeServer, renderApp, resetApp, withStatus } from "../../../../testing/appHarness";

afterEach(resetApp);

const detail = (overrides: Partial<ServiceDetail> = {}): ServiceDetail => ({
  projectName: "shop",
  name: "web",
  type: "app",
  status: "running",
  replicas: { running: 1, desired: 1 },
  activeAction: null,
  runtimeUncertain: null,
  wake: ["succeeded"],
  lastDeployedAt: "2026-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
  source: { type: "image", image: "traefik/whoami:v1.10", username: null, hasPassword: false },
  notes: "",
  notesHidden: false,
  stopped: false,
  primaryUrl: "https://shop.example.test/",
  pendingChanges: false,
  answering: false,
  ...overrides,
});

const domain = (overrides: Partial<DomainEntry> = {}): DomainEntry => ({
  id: "d1",
  host: "shop.example.test",
  path: "/",
  stripPath: false,
  https: true,
  primary: true,
  port: 80,
  destinationProtocol: "http",
  destinationPath: "/",
  upstreamServerName: null,
  upstreamCa: null,
  certificateResolver: null,
  wildcard: false,
  middlewares: [],
  composeService: null,
  redirectTo: null,
  url: "https://shop.example.test/",
  internalUrl: "http://shop_web:80/",
  ...overrides,
});

const DOMAIN = "/projects/shop/services/web/domains";

const show = (
  listening: ListeningPort[] | null,
  {
    domains = [domain()],
    service = detail(),
    ports = [] as number[],
    justStarted = false,
    change = domain({ port: 8080 }) as unknown,
  } = {},
) => {
  const server = installFakeServer({
    "GET /projects": { projects: [{ name: "shop", createdAt: "2026-01-01T00:00:00.000Z", services: [] }] },
    "GET /projects/shop/services/web": service,
    "GET /projects/shop/services/web/metrics": {
      cpuPercent: 0,
      memoryUsedBytes: 0,
      networkRxBytes: 0,
      networkTxBytes: 0,
      readAt: null,
    },
    [`GET ${DOMAIN}`]: { domains },
    [`GET ${DOMAIN}/exposed-ports`]: { ports, listening, justStarted },
    [`PUT ${DOMAIN}/d1`]: change,
  });
  renderApp(`/projects/shop/${service.type}/web/domains`);
  return server;
};

/** The mark of each row that says something of its port. */
const warned = () =>
  screen
    .queryAllByRole("img", { name: /^Port \d+ doesn't answer as it should$/ })
    .map((lamp) => lamp.getAttribute("aria-label"));

const asked = (server: ReturnType<typeof show>) =>
  server.calls.some(({ path }) => path.endsWith("/exposed-ports"));

describe("a domain that leads to a port nobody answers on", () => {
  it("says what the service listens on, and gives the domain that port in one click", async () => {
    const settings = {
      host: "shop.example.test",
      path: "/shop",
      stripPath: true,
      https: true,
      destinationProtocol: "https",
      destinationPath: "/inside",
      upstreamServerName: "inside.example.test",
      upstreamCa: "-----BEGIN CERTIFICATE-----",
      certificateResolver: "dns",
      wildcard: true,
      middlewares: ["cache@file"],
      redirectTo: null,
    } as const;
    const server = show(
      [
        { port: 8080, reach: "everywhere" },
        { port: 9229, reach: "itself" },
      ],
      { domains: [domain({ ...settings, middlewares: [...settings.middlewares] })] },
    );

    expect(await screen.findByText("Nothing listens on this port. web listens on 8080.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Use port 8080" }));

    expect(await screen.findByText("shop.example.test leads to port 8080 now.")).toBeTruthy();
    // Nothing else of the domain changes.
    expect(server.calls.filter(({ method }) => method === "PUT").map(({ body }) => body)).toEqual([
      { ...settings, port: 8080 },
    ]);
    // The rows are read again: what they say follows.
    const reads = (end: string) =>
      server.calls.filter(({ method, path }) => method === "GET" && path.endsWith(end));
    await waitFor(() => expect(reads("/exposed-ports").length).toBeGreaterThan(1));
    expect(reads("/domains").length).toBeGreaterThan(1);
  });

  it("keeps what somebody else changed since the page read it", async () => {
    const server = show([{ port: 8080, reach: "everywhere" }]);
    const button = await screen.findByRole("button", { name: "Use port 8080" });
    server.set({ [`GET ${DOMAIN}`]: { domains: [domain({ middlewares: ["password@file"] })] } });
    fireEvent.click(button);

    expect(await screen.findByText("shop.example.test leads to port 8080 now.")).toBeTruthy();
    expect(server.calls.find(({ method }) => method === "PUT")?.body).toMatchObject({
      port: 8080,
      middlewares: ["password@file"],
    });
  });

  it.each([
    ["put its port right", [domain({ port: 9000 })]],
    ["removed it", []],
  ])("does nothing once somebody else %s", async (_, domains) => {
    const server = show([{ port: 8080, reach: "everywhere" }]);
    const button = await screen.findByRole("button", { name: "Use port 8080" });
    server.set({ [`GET ${DOMAIN}`]: { domains } });
    fireEvent.click(button);

    expect(await screen.findByText(/^Somebody changed shop\.example\.test meanwhile/)).toBeTruthy();
    expect(server.calls.some(({ method }) => method === "PUT")).toBe(false);
  });

  it("offers nothing of an app that has just started, whose site may open last", async () => {
    show([{ port: 9404, reach: "everywhere" }], { justStarted: true });
    expect(
      await screen.findByText(
        "Nothing listens on this port. web listens on 9404. It started less than two minutes ago, and may open others.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Use port/ })).toBeNull();
  });

  it("says so when the domain can't be changed", async () => {
    show([{ port: 8080, reach: "everywhere" }], {
      domains: [domain({ host: "kept.example.test" })],
      change: withStatus(403, { error: { code: "forbidden", message: "You can't change this." } }),
    });

    fireEvent.click(await screen.findByRole("button", { name: "Use port 8080" }));
    expect(await screen.findByText(/don't have|can't|not allowed/i)).toBeTruthy();
    expect(screen.queryByText(/^kept\.example\.test leads to/)).toBeNull();
  });

  it("offers what the image declares first, and three ports at most", async () => {
    show(
      [3000, 5000, 8080, 9000].map((port) => ({ port, reach: "everywhere" as const })),
      { ports: [8080] },
    );

    expect(
      await screen.findByText("Nothing listens on this port. web listens on 8080, 3000, 5000, and 9000."),
    ).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^Use port/ }).map((one) => one.textContent)).toEqual([
      "Use port 8080",
      "Use port 3000",
      "Use port 5000",
    ]);
  });

  it("speaks of the domain it is about, and not of the others", async () => {
    show([{ port: 8080, reach: "everywhere" }], {
      domains: [
        domain({ port: 8080, internalUrl: "http://shop_web:8080/" }),
        domain({ id: "d2", host: "old.example.test", primary: false, port: 3000 }),
        domain({ id: "d3", host: "gone.example.test", primary: false, redirectTo: "shop.example.test" }),
      ],
    });

    const said = await screen.findAllByText(/Nothing listens on this port/);
    expect(said).toHaveLength(1);
    expect(
      within(said[0]?.closest("li") as HTMLElement).getByText("https://shop.example.test/"),
    ).toBeTruthy();
  });

  it.each<[string, ListeningPort[], RegExp]>([
    ["nothing yet", [], /^Nothing in web listens on any port yet/],
    [
      "itself only",
      [{ port: 80, reach: "itself" }],
      /^web listens on this port from inside its own container/,
    ],
    [
      "itself elsewhere",
      [{ port: 3000, reach: "itself" }],
      /web listens on 3000, from inside its own container/,
    ],
    ["one address", [{ port: 80, reach: "one_address" }], /may stop answering the next time it starts/],
  ])("says so, with no port to use, of one that listens on %s", async (_name, listening, said) => {
    show(listening);

    expect(await screen.findByText(said)).toBeTruthy();
    expect(warned()).toEqual(["Port 80 doesn't answer as it should"]);
    expect(screen.queryByRole("button", { name: /^Use port/ })).toBeNull();
  });
});

describe("a domain that has nothing to put right", () => {
  it.each<[string, ListeningPort[] | null]>([
    ["is answered on its port", [{ port: 80, reach: "everywhere" }]],
    ["is of a service nothing is known of", null],
  ])("says nothing when it %s", async (_name, listening) => {
    const server = show(listening);

    await screen.findByText("https://shop.example.test/");
    await waitFor(() => expect(asked(server)).toBe(true));
    expect(warned()).toEqual([]);
  });

  it.each<[string, Partial<ServiceDetail>]>([
    ["is stopped", { status: "stopped", stopped: true }],
    ["is a box", { type: "box" }],
    [
      "is being deployed",
      {
        activeAction: {
          id: "a1",
          type: "service.deploy",
          status: "running",
        } as ServiceDetail["activeAction"],
      },
    ],
  ])("doesn't ask what listens while the service %s", async (_name, overrides) => {
    const server = show([{ port: 8080, reach: "everywhere" }], { service: detail(overrides) });

    await screen.findByText("https://shop.example.test/");
    expect(asked(server)).toBe(false);
    expect(warned()).toEqual([]);
  });
});
