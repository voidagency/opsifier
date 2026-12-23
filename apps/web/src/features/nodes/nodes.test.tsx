// @vitest-environment jsdom
import "../../testing/browser-stubs";
import { actionsTopic, nodeTopic, servicesMetricsTopic } from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { installFakeServer, renderApp, resetApp, withStatus } from "../../testing/appHarness";
import { detailOn, managedNode, serviceOn, splitProject } from "../../testing/nodes";
import { chooseNode } from "./chosen";

afterEach(resetApp);

const NODES = { "GET /nodes": { nodes: [managedNode()] } };

/** Opens the menu of the top bar and picks a server there, which also says how that one is. */
async function pick(name: string) {
  fireEvent.keyDown(await screen.findByRole("button", { name: /^Node shown/ }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitemradio", { name: new RegExp(`\\b${name}\\b`) }));
}

const link = (name: string) => screen.queryByRole("link", { name });

describe("a panel with its own server alone", () => {
  it("says nothing of nodes", async () => {
    installFakeServer(splitProject([serviceOn(null, "back")]));
    renderApp("/projects/shop");

    await screen.findByRole("link", { name: "back" });
    expect(screen.queryByRole("button", { name: /^Node shown/ })).toBeNull();
    expect(screen.queryByText("main")).toBeNull();
  });

  it("does not offer a node that has not joined yet", async () => {
    installFakeServer({ ...splitProject(), "GET /nodes": { nodes: [managedNode({ status: "waiting" })] } });
    renderApp("/projects/shop");

    await screen.findByRole("link", { name: "back" });
    expect(screen.queryByRole("button", { name: /^Node shown/ })).toBeNull();
  });
});

describe("choosing the node shown", () => {
  it("narrows a project to one server and back, and marks where each service is", async () => {
    installFakeServer({ ...NODES, ...splitProject() });
    renderApp("/projects/shop");

    await screen.findByRole("link", { name: "back" });
    expect(await screen.findByTitle("On edge")).toBeTruthy();
    expect(screen.getByTitle("On Main server")).toBeTruthy();

    await pick("edge");
    await waitFor(() => expect(link("back")).toBeNull());
    expect(link("front")).toBeTruthy();
    expect(screen.getByText("1 more service on another server.")).toBeTruthy();

    await pick("Main server");
    await waitFor(() => expect(link("front")).toBeNull());
    expect(link("back")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Show all nodes" }));
    await waitFor(() => expect(link("front")).toBeTruthy());
    expect(link("back")).toBeTruthy();
    expect(screen.queryByText(/more service/)).toBeNull();
  });

  it("is remembered, and forgotten once the node is gone", async () => {
    chooseNode("edge");
    const server = installFakeServer({ ...NODES, ...splitProject() });
    const app = renderApp("/projects/shop");

    await screen.findByRole("link", { name: "front" });
    expect(link("back")).toBeNull();

    server.set({ "GET /nodes": { nodes: [managedNode({ id: "n2", name: "other" })] } });
    await app.queryClient.invalidateQueries({ queryKey: ["nodes"] });
    await waitFor(() => expect(link("back")).toBeTruthy());
  });

  it("says that nothing is on the node, with the way to see everything", async () => {
    chooseNode("edge");
    installFakeServer({ ...NODES, ...splitProject([serviceOn(null, "back")]) });
    renderApp("/projects/shop");

    expect(await screen.findByText("Nothing here is on edge.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show all nodes" }));
    expect(await screen.findByRole("link", { name: "back" })).toBeTruthy();
  });

  it("adds up the figures every server measures", async () => {
    installFakeServer({ ...NODES, ...splitProject() });
    const app = renderApp("/projects/shop");
    await screen.findByTitle("On edge");
    const reading = (serviceName: string, memoryUsedBytes: number) => ({
      available: true,
      readAt: "2026-01-01T00:00:00.000Z",
      services: [
        {
          projectName: "shop",
          serviceName,
          tasks: [
            {
              taskId: serviceName,
              slot: 1,
              cpuPercent: 1,
              memoryUsedBytes,
              memoryLimitBytes: 512 * 1024 ** 2,
              memoryPercent: null,
              networkRxBytes: 0,
              networkTxBytes: 0,
            },
          ],
        },
      ],
    });

    app.emit(servicesMetricsTopic, reading("back", 64 * 1024 ** 2));
    app.emit(nodeTopic("edge", servicesMetricsTopic), reading("front", 128 * 1024 ** 2));

    expect(await screen.findByTitle(/^back: Memory: 64 MB/)).toBeTruthy();
    expect(screen.getByTitle(/^front: Memory: 128 MB/)).toBeTruthy();
  });
});

describe("creating a service", () => {
  it("asks which server it goes on, and starts from the one shown", async () => {
    chooseNode("edge");
    const server = installFakeServer({
      ...NODES,
      ...splitProject(),
      "POST /projects/shop/services": serviceOn("edge", "api"),
    });
    renderApp("/projects/shop/create");

    fireEvent.click(await screen.findByRole("button", { name: /^App/ }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByRole("combobox", { name: "Node" }).textContent).toBe("edge");
    fireEvent.change(dialog.getByLabelText("Service name"), { target: { value: "api" } });
    fireEvent.click(dialog.getByRole("button", { name: "Add" }));

    await waitFor(() =>
      expect(server.calls.find(({ method }) => method === "POST")?.body).toMatchObject({
        name: "api",
        node: "edge",
      }),
    );
  });
});

describe("a node that can't be reached", () => {
  const since = new Date(Date.now() - 5 * 60_000).toISOString();
  const away = { "GET /nodes": { nodes: [managedNode({ status: "unreachable", since })] } };
  const unreachable = withStatus(503, {
    error: { code: "node_unreachable", message: "edge can't be reached.", params: { node: "edge" } },
  });

  it("never shows its services in the green of old news", async () => {
    installFakeServer({
      ...away,
      ...splitProject([serviceOn(null, "back"), serviceOn("edge", "front", { staleSince: since })]),
    });
    renderApp("/projects/shop");

    const row = (await screen.findByRole("link", { name: "front" })).closest("li, tr") as HTMLElement;
    const lamp = await within(row).findByRole("img", { name: "Out of reach" });
    expect(lamp.closest("[data-state]")?.getAttribute("data-state")).toBe("unknown");
    expect(
      within(row).getByRole("img", { name: /edge can't be reached. Last known state, 5 min/ }),
    ).toBeTruthy();
    // Nor is the whole called fine.
    expect(await screen.findByRole("link", { name: "1 problem · edge is out of reach" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "All clear" })).toBeNull();
  });

  it("keeps a page that was open, says how old it is and offers no action", async () => {
    const server = installFakeServer({
      ...NODES,
      ...splitProject(),
      "GET /projects/shop/services/front": detailOn("edge", "front"),
    });
    const app = renderApp("/projects/shop/app/front");
    const deploy = await screen.findByRole("button", { name: "Deploy" });
    expect(deploy.getAttribute("aria-disabled")).not.toBe("true");

    server.set({ ...away, "GET /projects/shop/services/front": unreachable });
    await app.queryClient.refetchQueries({ queryKey: ["services", "shop", "front"] });

    expect(await screen.findByText(/^This is its last known state/)).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Deploy" }).getAttribute("aria-disabled")).toBe("true"),
    );
  });

  it("says why a page can't be opened", async () => {
    installFakeServer({ ...away, ...splitProject(), "GET /projects/shop/services/front": unreachable });
    renderApp("/projects/shop/app/front");

    expect(await screen.findByText(/edge can't be reached right now/)).toBeTruthy();
  });
});

describe("what the panel does not cover on nodes yet", () => {
  it("names the services left out, on the pages it concerns", async () => {
    installFakeServer({ ...NODES, ...splitProject(), "GET /projects/shop/env": { names: [] } });
    renderApp("/projects/shop/settings");

    const notes = await screen.findAllByText(
      "Only covers services on the panel's own server. Not covered yet: front (edge).",
    );
    expect(notes.length).toBeGreaterThan(4);
  });

  it("says nothing for a project that is whole on the panel's own server", async () => {
    installFakeServer({
      ...NODES,
      ...splitProject([serviceOn(null, "back")]),
      "GET /projects/shop/env": { names: [] },
    });
    renderApp("/projects/shop/settings");

    await screen.findByRole("heading", { name: "Destroy this project" });
    expect(screen.queryByText(/Not covered yet/)).toBeNull();
  });
});

describe("the activity", () => {
  const action = (id: string, node: string | null) => ({
    id,
    type: "service.deploy",
    title: `Deploy shop/${id}`,
    status: "succeeded",
    phase: null,
    projectName: "shop",
    serviceName: id,
    createdAt: "2026-01-01T00:00:00.000Z",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:12.000Z",
    error: null,
    hasLog: false,
    actorEmail: null,
    origin: "system",
    originDetail: null,
    node,
  });

  it("asks for the node shown, and lets no other one's news in", async () => {
    chooseNode("edge");
    installFakeServer({
      ...NODES,
      "GET /actions": (_body: unknown, url: URL) => ({
        items: url.searchParams.get("node") === "edge" ? [action("front", "edge")] : [action("back", null)],
        nextCursor: null,
      }),
    });
    const app = renderApp("/activity");
    const page = within(await screen.findByRole("main"));

    expect(await page.findByText("shop/front")).toBeTruthy();
    expect(page.queryByText("shop/back")).toBeNull();

    app.emit(actionsTopic, action("cron", null));
    app.emit(actionsTopic, action("cache", "edge"));
    expect(await page.findByText("shop/cache")).toBeTruthy();
    expect(page.queryByText("shop/cron")).toBeNull();
  });
});
