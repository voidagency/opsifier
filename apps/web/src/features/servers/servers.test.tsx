// @vitest-environment jsdom
import "../../testing/browser-stubs";
import { nodeTopic, servicesMetricsTopic } from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { expectLocation, installFakeServer, renderApp, resetApp, SIGNED_IN } from "../../testing/appHarness";
import { managedNode, serviceOn } from "../../testing/nodes";
import { chooseNode } from "../nodes/chosen";

afterEach(resetApp);

const GB = 1024 ** 3;
const MAIN = { label: "Lyon", place: "France", closed: false, services: 2 };
const system = (memory: number) => ({
  readAt: "2026-01-01T12:00:00.000Z",
  origin: "host",
  cpu: { percent: 10, cores: 8, load: null },
  memory: { usedBytes: (memory * 40 * GB) / 100, totalBytes: 40 * GB, percent: memory },
  disk: { usedBytes: 20 * GB, totalBytes: 100 * GB, percent: 20, path: "/var/lib/opsifier" },
  network: { scope: "containers", origin: "docker", rxBytesPerSecond: 0, txBytesPerSecond: 0 },
  docker: { available: true, lastSeenAt: "2026-01-01T12:00:00.000Z" },
});
const project = (name: string, services: ReturnType<typeof serviceOn>[]) => ({
  name,
  createdAt: "2026-01-01T00:00:00.000Z",
  services: services.map((service) => ({ ...service, projectName: name })),
});
const routes = {
  "GET /nodes": { main: MAIN, nodes: [managedNode({ place: "Paris" })] },
  "GET /projects": {
    projects: [
      project("blog", [serviceOn(null, "site")]),
      project("shop", [serviceOn(null, "back"), serviceOn("edge", "front")]),
    ],
  },
  "GET /monitor/system": system(84),
  "GET /nodes/edge/monitor/system": system(21),
};
const section = (name: string) => screen.findByRole("region", { name });
const reading = (projectName: string, serviceName: string, memoryUsedBytes: number) => ({
  projectName,
  serviceName,
  tasks: [
    {
      taskId: serviceName,
      slot: 1,
      cpuPercent: 1,
      memoryUsedBytes,
      memoryLimitBytes: GB,
      memoryPercent: null,
      networkRxBytes: 0,
      networkTxBytes: 0,
    },
  ],
});
const weighed = (services: unknown[]) => ({ available: true, readAt: "2026-01-01T00:00:00.000Z", services });

describe("the page of the servers", () => {
  it("tells side by side where each one is, how full it is and what it runs", async () => {
    installFakeServer(routes);
    renderApp("/servers");

    const main = within(await section("Lyon"));
    expect(main.getByText("France")).toBeTruthy();
    expect(main.getByText("2 projects · 2 services")).toBeTruthy();
    expect((await main.findByRole("meter", { name: "Memory, Lyon" })).getAttribute("aria-valuenow")).toBe(
      "84",
    );
    expect(main.getByRole("link", { name: "back: Running" })).toBeTruthy();
    expect(main.queryByRole("link", { name: "front: Running" })).toBeNull();

    const edge = within(await section("edge"));
    expect(edge.getByText("Paris")).toBeTruthy();
    expect(edge.getByText("1 project · 1 service")).toBeTruthy();
    expect(edge.getByRole("link", { name: "front: Running" })).toBeTruthy();
  });

  it("puts the heaviest projects of a server first, and keeps them where they are", async () => {
    installFakeServer(routes);
    const app = renderApp("/servers");
    const main = within(await section("Lyon"));
    const names = () => main.getAllByRole("link", { name: /^(blog|shop)$/ }).map((link) => link.textContent);
    expect(names()).toEqual(["blog", "shop"]);

    app.emit(
      servicesMetricsTopic,
      weighed([reading("blog", "site", GB / 8), reading("shop", "back", GB / 2)]),
    );
    await waitFor(() => expect(names()).toEqual(["shop", "blog"]));
    expect(main.getByTitle("Memory used by shop on this server").textContent).toBe("512 MB");

    app.emit(servicesMetricsTopic, weighed([reading("blog", "site", GB), reading("shop", "back", GB / 2)]));
    await waitFor(() =>
      expect(main.getByTitle("Memory used by blog on this server").textContent).toBe("1.0 GB"),
    );
    expect(names()).toEqual(["shop", "blog"]);

    app.emit(nodeTopic("edge", servicesMetricsTopic), weighed([reading("shop", "front", GB / 4)]));
    expect(
      await within(await section("edge")).findByText("256 MB", {
        selector: "[title^='Memory used by shop']",
      }),
    ).toBeTruthy();
  });

  it("finds a service on whichever server it is", async () => {
    installFakeServer(routes);
    renderApp("/servers");
    const edge = within(await section("edge"));
    const main = within(await section("Lyon"));

    fireEvent.change(screen.getByRole("searchbox", { name: "Find a project or a service" }), {
      target: { value: "front" },
    });
    expect(await main.findByText("Nothing on Lyon matches.")).toBeTruthy();
    expect(edge.getByRole("link", { name: "front: Running" })).toBeTruthy();

    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "shop" } });
    expect(await main.findByRole("link", { name: "back: Running" })).toBeTruthy();
    expect(main.queryByRole("link", { name: "site: Running" })).toBeNull();
  });

  it("goes from a server to the pages narrowed to it", async () => {
    installFakeServer(routes);
    const app = renderApp("/servers");
    fireEvent.click(within(await section("edge")).getByRole("button", { name: "Show only this one" }));
    await expectLocation(app, "/");
    expect(await screen.findByRole("button", { name: "Node shown: edge" })).toBeTruthy();
  });

  it("closes a server to new services, and opens it again", async () => {
    const server = installFakeServer({
      ...routes,
      "PATCH /nodes/main": { ...MAIN, closed: true },
      "PATCH /nodes/edge": managedNode(),
    });
    renderApp("/servers");
    const act = async (name: string, item: string) => {
      fireEvent.keyDown(await screen.findByRole("button", { name: `What to do with ${name}` }), {
        key: "Enter",
      });
      fireEvent.click(await screen.findByRole("menuitem", { name: item }));
    };

    await act("Lyon", "Close to new services");
    server.set({ "GET /nodes": { main: { ...MAIN, closed: true }, nodes: [managedNode({ closed: true })] } });
    await waitFor(() =>
      expect(server.calls).toContainEqual({ method: "PATCH", path: "/nodes/main", body: { closed: true } }),
    );
    expect(await within(await section("Lyon")).findByText("Closed to new services")).toBeTruthy();

    await act("edge", "Take new services again");
    await waitFor(() =>
      expect(server.calls).toContainEqual({ method: "PATCH", path: "/nodes/edge", body: { closed: false } }),
    );
  });

  it("lets the main server be given a name and a place", async () => {
    const server = installFakeServer({ ...routes, "PATCH /nodes/main": MAIN });
    renderApp("/servers");
    fireEvent.keyDown(await screen.findByRole("button", { name: "What to do with Lyon" }), {
      key: "Enter",
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect((dialog.getByLabelText(/^Place/) as HTMLInputElement).value).toBe("France");
    fireEvent.change(dialog.getByLabelText(/^Name/), { target: { value: "Rabat" } });
    fireEvent.change(dialog.getByLabelText(/^Place/), { target: { value: "" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(server.calls).toContainEqual({
        method: "PATCH",
        path: "/nodes/main",
        body: { label: "Rabat", place: "" },
      }),
    );
  });

  it("shows someone who is no administrator their services, without readings nor settings", async () => {
    const server = installFakeServer({
      ...routes,
      "GET /auth/session": { ...SIGNED_IN, user: { ...SIGNED_IN.user, role: "member", hostAdmin: false } },
    });
    renderApp("/servers");
    expect(within(await section("edge")).getByRole("link", { name: "front: Running" })).toBeTruthy();
    expect(screen.queryByRole("meter", { name: /^Memory, / })).toBeNull();
    expect(screen.queryByRole("button", { name: /^What to do with/ })).toBeNull();
    expect(server.calls.some(({ path }) => path.endsWith("/monitor/system"))).toBe(false);
  });

  it("says so on a panel with its own server alone", async () => {
    installFakeServer({ ...routes, "GET /nodes": { nodes: [] } });
    renderApp("/servers");
    expect(await screen.findByText("This panel has one server for now")).toBeTruthy();
  });
});

describe("the server shown, in the address", () => {
  const search = (app: ReturnType<typeof renderApp>) =>
    app.router.state.location.search as { server?: string };

  it("follows the choice, stays on every link and leaves with it", async () => {
    installFakeServer(routes);
    const app = renderApp("/servers");
    fireEvent.click(within(await section("edge")).getByRole("button", { name: "Show only this one" }));
    await waitFor(() => expect(search(app).server).toBe("edge"));
    const [link] = await screen.findAllByRole("link", { name: "Domains" });
    expect(link?.getAttribute("href")).toBe("/domains?server=edge");

    chooseNode(null);
    await waitFor(() => expect(search(app).server).toBeUndefined());
    expect(app.location()).toBe("/");
  });

  it("leads: a link opens on the server it names, whatever this browser showed last", async () => {
    chooseNode("main");
    installFakeServer(routes);
    const app = renderApp("/?server=edge");
    expect(await screen.findByRole("button", { name: "Node shown: edge" })).toBeTruthy();
    expect(search(app).server).toBe("edge");
  });

  it("takes in the server chosen before, and drops one it does not know", async () => {
    chooseNode("edge");
    installFakeServer(routes);
    const app = renderApp("/projects/shop?server=gone");
    expect(await screen.findByRole("button", { name: "Node shown: edge" })).toBeTruthy();
    await waitFor(() => expect(search(app).server).toBe("edge"));
    expect(app.location()).toBe("/projects/shop");
  });

  it("says nothing on a panel with its own server alone", async () => {
    installFakeServer({ ...routes, "GET /nodes": { nodes: [] } });
    const app = renderApp("/?server=edge");
    await waitFor(() => expect(search(app).server).toBeUndefined());
  });
});

describe("where something new goes", () => {
  const open = async () => {
    fireEvent.click(await screen.findByRole("button", { name: /^App/ }));
    return within(await screen.findByRole("dialog"));
  };

  it("names a server with more room when the one chosen is nearly full", async () => {
    installFakeServer({ ...routes, "GET /projects/shop": project("shop", []) });
    renderApp("/projects/shop/create");
    const dialog = await open();
    expect(dialog.getByRole("combobox", { name: "Node" }).textContent).toBe("Lyon, France");
    expect(await dialog.findByText("Lyon already uses 84% of its memory. edge has more room.")).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Choose edge" }));
    expect(dialog.getByRole("combobox", { name: "Node" }).textContent).toBe("edge, Paris");
    expect(dialog.queryByText(/has more room/)).toBeNull();
  });

  it("starts from a server that takes new services", async () => {
    installFakeServer({
      ...routes,
      "GET /nodes": { main: { ...MAIN, closed: true }, nodes: [managedNode()] },
      "GET /projects/shop": project("shop", []),
    });
    renderApp("/projects/shop/create");
    const dialog = await open();
    await waitFor(() => expect(dialog.getByRole("combobox", { name: "Node" }).textContent).toBe("edge"));
  });
});
