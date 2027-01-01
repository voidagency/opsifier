// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type { PrivateLink, PrivateServer, ProjectNetworkState } from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  expectLocation,
  installFakeServer,
  renderApp,
  resetApp,
  SIGNED_IN,
  withStatus,
} from "../../testing/appHarness";
import { detailOn, managedNode, serviceOn, splitProject } from "../../testing/nodes";

afterEach(resetApp);

const NODES = { main: { label: "Lyon", place: null, closed: false, services: 1 }, nodes: [managedNode()] };

const serverOf = (server: string, overrides: Partial<PrivateServer> = {}): PrivateServer => ({
  server,
  state: "up",
  problem: null,
  port: 51820,
  address: server === "main" ? "192.0.2.1" : "203.0.113.7",
  ...overrides,
});
const linkOf = (overrides: Partial<PrivateLink> = {}): PrivateLink => ({
  servers: ["main", "edge"],
  connected: true,
  lastSeenAt: new Date().toISOString(),
  ...overrides,
});

const network = (overrides: Partial<ProjectNetworkState> = {}): ProjectNetworkState => ({
  enabled: true,
  servers: [serverOf("main"), serverOf("edge")],
  links: [linkOf()],
  endpoints: [
    {
      service: "db",
      server: "edge",
      host: "shop_db",
      port: 5432,
      otherHosts: ["shop-db"],
      reachableFrom: ["main", "edge"],
    },
    {
      service: "back",
      server: "main",
      host: "shop_back",
      port: null,
      otherHosts: [],
      reachableFrom: ["main", "edge"],
    },
  ],
  ...overrides,
});
const alone = (state: ProjectNetworkState): ProjectNetworkState => ({
  ...state,
  endpoints: state.endpoints.map((endpoint) => ({ ...endpoint, reachableFrom: [endpoint.server] })),
});

const routes = {
  "GET /nodes": NODES,
  ...splitProject([serviceOn(null, "back"), serviceOn("edge", "db", { type: "postgres" })]),
  "GET /projects/shop/env": { names: [] },
  "GET /projects/shop/private-network": network(),
};

describe("the private network of a project", () => {
  it("gives the address of each service and the servers it is reached from", async () => {
    installFakeServer(routes);
    renderApp("/projects/shop/settings");

    // The first page of this file also loads the whole panel.
    const address = await screen.findByText("shop_db:5432", undefined, { timeout: 5_000 });
    const row = address.closest("tr") as HTMLElement;
    expect(within(row).getByText("edge")).toBeTruthy();
    expect(within(row).getByText("Lyon, edge")).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Copy the private address of db" })).toBeTruthy();
    // Nothing says what port this one listens on.
    expect(screen.getByText("shop_back")).toBeTruthy();
    expect(screen.getByText("Lyon and edge are connected")).toBeTruthy();
    expect(screen.queryByText(/^Open UDP port/)).toBeNull();
  });

  it("says which port to open when two servers don't meet", async () => {
    installFakeServer({
      ...routes,
      "GET /projects/shop/private-network": network({
        servers: [serverOf("main"), serverOf("edge", { port: 51999 })],
        links: [linkOf({ connected: false, lastSeenAt: null })],
      }),
    });
    renderApp("/projects/shop/settings");
    expect(await screen.findByText("Lyon and edge are not connected")).toBeTruthy();
    expect(
      screen.getByText(
        "Open UDP port 51820 of Lyon, or 51999 of edge, to the other server. One of the two is enough.",
      ),
    ).toBeTruthy();
  });

  it("says that two servers are still looking for each other before it sends anybody to a firewall", async () => {
    installFakeServer({
      ...routes,
      "GET /projects/shop/private-network": network({
        servers: [serverOf("main"), serverOf("edge", { state: "starting" })],
        links: [linkOf({ connected: false, lastSeenAt: null })],
      }),
    });
    renderApp("/projects/shop/settings");
    expect(await screen.findByText("Lyon and edge are connecting")).toBeTruthy();
    expect(screen.queryByText(/^Open UDP port/)).toBeNull();
  });

  it("says what is wrong with a server rather than send people to its firewall", async () => {
    installFakeServer({
      ...routes,
      "GET /projects/shop/private-network": network({
        servers: [
          serverOf("main"),
          serverOf("edge", { state: "failed", problem: { code: "no_wireguard", detail: "Not supported" } }),
        ],
        links: [linkOf({ connected: false, lastSeenAt: null })],
      }),
    });
    renderApp("/projects/shop/settings");
    expect(
      await screen.findByText("The kernel of edge has no WireGuard. It takes Linux 5.6 or later."),
    ).toBeTruthy();
    expect(screen.getByText("Lyon and edge are not connected")).toBeTruthy();
    expect(screen.queryByText(/^Open UDP port/)).toBeNull();
  });

  it("is turned on at once, and off once somebody has read what that cuts", async () => {
    const off = alone(network({ enabled: false, links: [] }));
    const server = installFakeServer({
      ...routes,
      "GET /projects/shop/private-network": off,
      "PUT /projects/shop/private-network": (body: unknown) =>
        (body as { enabled: boolean }).enabled ? network() : off,
    });
    renderApp("/projects/shop/settings");
    const toggle = await screen.findByRole("switch", {
      name: /^Connect its services from one server to another/,
    });
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    server.set({ "GET /projects/shop/private-network": network() });
    fireEvent.click(toggle);
    expect(await screen.findByText("Lyon and edge are connected")).toBeTruthy();
    const puts = () => server.calls.filter(({ method }) => method === "PUT").map(({ body }) => body);
    expect(puts()).toEqual([{ enabled: true }]);

    fireEvent.click(toggle);
    const dialog = within(await screen.findByRole("dialog", { name: "Disconnect the servers of shop?" }));
    expect(puts()).toHaveLength(1);
    server.set({ "GET /projects/shop/private-network": off });
    fireEvent.click(dialog.getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(puts()).toEqual([{ enabled: true }, { enabled: false }]));
    await waitFor(() => expect(screen.queryByText("Lyon and edge are connected")).toBeNull());
  });

  it("keeps the switch where it was when the panel refuses, and says why", async () => {
    installFakeServer({
      ...routes,
      "GET /projects/shop/private-network": alone(network({ enabled: false, links: [] })),
      "PUT /projects/shop/private-network": withStatus(409, {
        error: { code: "project_moving", message: "shop is moving.", params: { project: "shop" } },
      }),
    });
    renderApp("/projects/shop/settings");
    const toggle = await screen.findByRole("switch", {
      name: /^Connect its services from one server to another/,
    });
    fireEvent.click(toggle);
    expect(await screen.findByText(/^shop is changing servers/)).toBeTruthy();
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });

  it("isn't there on a panel with one server", async () => {
    const server = installFakeServer({
      ...routes,
      ...splitProject([serviceOn(null, "back")]),
      "GET /nodes": { nodes: [] },
    });
    renderApp("/projects/shop/settings");
    expect(await screen.findByRole("heading", { name: "Duplicate" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Private network" })).toBeNull();
    expect(server.calls.some(({ path }) => path.includes("private-network"))).toBe(false);
  });
});

describe("the private address on the page of a service", () => {
  const DB = "/projects/shop/services/db";
  const page = {
    ...routes,
    [`GET ${DB}`]: detailOn("edge", "db", { type: "postgres" }),
    [`GET ${DB}/credentials`]: {
      engine: "postgres",
      user: "postgres",
      hasRootPassword: false,
      databaseName: "shop",
      internal: { host: "shop_db", port: 5432, maskedUrl: "postgres://postgres:••••@shop_db:5432/shop" },
      external: null,
      rotationUnresolved: false,
    },
    "GET /projects/shop/services/back": detailOn(null, "back"),
  };

  it("says that the other server of the project reaches a database, and where", async () => {
    installFakeServer(page);
    renderApp("/projects/shop/postgres/db/");
    const row = (await screen.findByText("From Lyon")).parentElement as HTMLElement;
    expect(within(row).getByText("shop_db:5432")).toBeTruthy();
    expect(within(row).getByRole("img", { name: "Reached at the same address" })).toBeTruthy();
  });

  it("leads an administrator to the switch while the network is off", async () => {
    installFakeServer({
      ...page,
      "GET /projects/shop/private-network": alone(network({ enabled: false, links: [] })),
    });
    const app = renderApp("/projects/shop/postgres/db/");
    fireEvent.click(await screen.findByRole("link", { name: "Private network off" }));
    await expectLocation(app, "/projects/shop/settings");
  });

  it("says when no other server reaches it, and which ones don't when some do", async () => {
    installFakeServer({ ...page, "GET /projects/shop/private-network": alone(network()) });
    renderApp("/projects/shop/postgres/db/");
    expect(await screen.findByRole("link", { name: "Not reached" })).toBeTruthy();
    resetApp();

    const three = network({ servers: [serverOf("main"), serverOf("edge"), serverOf("west")] });
    installFakeServer({ ...page, "GET /projects/shop/private-network": three });
    renderApp("/projects/shop/postgres/db/");
    expect(await screen.findByRole("link", { name: "Not reached from west" })).toBeTruthy();
    expect(screen.getByText("From Lyon and west")).toBeTruthy();
  });

  it("is on an app's page too, and nothing of it for a viewer", async () => {
    installFakeServer(page);
    renderApp("/projects/shop/app/back");
    const section = (await screen.findByRole("heading", { name: "Private address" }))
      .parentElement as HTMLElement;
    expect(within(section).getAllByText("shop_back")).toHaveLength(2);
    expect(within(section).getByText("From edge")).toBeTruthy();
    resetApp();

    const server = installFakeServer({
      ...page,
      "GET /auth/session": { ...SIGNED_IN, user: { ...SIGNED_IN.user, role: "member", hostAdmin: false } },
      "GET /auth/identity": {
        user: { id: "u1", email: "admin@example.com", role: "member", owner: false, hostAdmin: false },
        credential: { kind: "session", level: null, name: null },
        projects: [{ name: "shop", role: "viewer" }],
        operations: [],
      },
    });
    renderApp("/projects/shop/app/back");
    expect(await screen.findByRole("navigation", { name: "Service sections" })).toBeTruthy();
    await waitFor(() => expect(server.calls.some(({ path }) => path === "/auth/identity")).toBe(true));
    expect(screen.queryByRole("heading", { name: "Private address" })).toBeNull();
    expect(server.calls.some(({ path }) => path.includes("private-network"))).toBe(false);
  });
});

describe("the private network in Settings, Nodes", () => {
  const settings = {
    ...routes,
    "GET /server/nodes": { nodes: [] },
    "GET /private-network": {
      servers: [
        serverOf("main"),
        serverOf("edge", { state: "failed", problem: { code: "port_taken", detail: null } }),
      ],
      links: [linkOf({ connected: false, lastSeenAt: null })],
    },
  };

  it("says how each server stands, and changes the port it is met on", async () => {
    const server = installFakeServer({
      ...settings,
      "PUT /private-network/servers/edge": {
        servers: [serverOf("main"), serverOf("edge", { state: "starting", port: 51999 })],
        links: [linkOf({ connected: false, lastSeenAt: null })],
      },
    });
    renderApp("/settings/server/nodes");
    const section = within(await screen.findByRole("region", { name: "Private network" }));
    expect(await section.findByText("Not working")).toBeTruthy();
    expect(section.getByRole("alert").textContent).toBe(
      "Something else on edge uses UDP port 51820. Choose another port for it in Settings, Nodes.",
    );

    fireEvent.click(section.getByRole("button", { name: "Change the port of edge" }));
    const dialog = within(await screen.findByRole("dialog", { name: "UDP port of edge" }));
    const field = dialog.getByLabelText("UDP port");
    fireEvent.change(field, { target: { value: "70000" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));
    expect(await dialog.findByText("Enter a port between 1 and 65535.")).toBeTruthy();
    expect(server.calls.some(({ method }) => method === "PUT")).toBe(false);

    server.set({
      "GET /private-network": {
        servers: [serverOf("main"), serverOf("edge", { state: "starting", port: 51999 })],
        links: [linkOf({ connected: false, lastSeenAt: null })],
      },
    });
    fireEvent.change(field, { target: { value: "51999" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(server.calls).toContainEqual({
        method: "PUT",
        path: "/private-network/servers/edge",
        body: { port: 51999 },
      }),
    );
    expect(await section.findByText("Starting")).toBeTruthy();
    expect(section.getByText("51999")).toBeTruthy();
    expect(section.queryByRole("alert")).toBeNull();
  });

  it("isn't there while the panel has one server", async () => {
    const server = installFakeServer({ ...settings, "GET /nodes": { nodes: [] } });
    renderApp("/settings/server/nodes");
    expect(await screen.findByRole("heading", { name: "Nodes" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Private network" })).toBeNull();
    expect(server.calls.some(({ path }) => path === "/private-network")).toBe(false);
  });
});
