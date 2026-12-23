// @vitest-environment jsdom
import "../../testing/browser-stubs";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeServer,
  installFakeServer,
  renderApp,
  resetApp,
  SIGNED_IN,
  withStatus,
} from "../../testing/appHarness";
import { managedNode } from "../../testing/nodes";
import { chooseNode } from "../nodes/chosen";

afterEach(resetApp);

const GB = 1024 ** 3;
const system = (cpu: number, cores: number, memory: number, disk: number) => ({
  readAt: "2026-01-01T12:00:00.000Z",
  origin: "host",
  cpu: { percent: cpu, cores, load: null },
  memory: { usedBytes: (memory * 40 * GB) / 100, totalBytes: 40 * GB, percent: memory },
  disk: { usedBytes: disk * GB, totalBytes: 100 * GB, percent: disk, path: "/var/lib/opsifier" },
  network: { scope: "containers", origin: "docker", rxBytesPerSecond: 1024, txBytesPerSecond: 2048 },
  docker: { available: true, lastSeenAt: "2026-01-01T12:00:00.000Z" },
});
const MAIN = system(33.1, 12, 78.4, 85);
const EDGE = system(5.2, 10, 21, 40);
const HISTORY = { range: "24h", step: "5m", stepSeconds: 300, points: [] };
const far = managedNode({ id: "n2", name: "far" });

const routes = {
  "GET /projects": { projects: [] },
  "GET /nodes": { nodes: [managedNode(), far] },
  "GET /monitor/system": MAIN,
  "GET /monitor/system/history": HISTORY,
  "GET /nodes/edge/monitor/system": EDGE,
  "GET /nodes/edge/monitor/system/history": HISTORY,
  "GET /nodes/far/monitor/system": EDGE,
};

const servers = () => screen.findByRole("region", { name: "Readings of every server" });
const asked = (server: FakeServer, path: string) => server.calls.some((call) => call.path === path);

describe("the readings of the Overview", () => {
  it("are those of every server, each on its own line", async () => {
    installFakeServer(routes);
    renderApp("/");

    const list = within(await servers());
    const main = await list.findByRole("meter", { name: "CPU, Main server" });
    expect(main.getAttribute("aria-valuenow")).toBe("33.1");
    expect(list.getAllByRole("listitem")).toHaveLength(3);

    const edge = within(list.getByRole("button", { name: "edge" }).closest("li") as HTMLElement);
    expect((await edge.findByRole("meter", { name: "CPU, edge" })).getAttribute("aria-valuenow")).toBe("5.2");
    expect(edge.getByRole("meter", { name: "Memory, edge" }).getAttribute("aria-valuenow")).toBe("21");
    expect(edge.getByRole("meter", { name: "Disk, edge" }).getAttribute("aria-valuenow")).toBe("40");
    expect(edge.getByText("10 cores")).toBeTruthy();
    expect(edge.getByText("40 GB / 100 GB")).toBeTruthy();
    expect(edge.getByRole("img", { name: "In" }).nextSibling?.textContent).toBe("1.0 KB/s");
    expect(edge.getByRole("img", { name: "Out" }).nextSibling?.textContent).toBe("2.0 KB/s");
  });

  it("say which server is away, and ask it for nothing", async () => {
    const server = installFakeServer({
      ...routes,
      "GET /nodes": { nodes: [managedNode(), { ...far, status: "unreachable" }] },
    });
    renderApp("/");

    const list = within(await servers());
    await list.findByRole("meter", { name: "CPU, edge" });
    const row = within(list.getByRole("button", { name: "far" }).closest("li") as HTMLElement);
    expect(row.getByText("Out of reach")).toBeTruthy();
    expect(row.getByText(/^Last answer /)).toBeTruthy();
    expect(row.queryByRole("meter")).toBeNull();
    expect(asked(server, "/nodes/far/monitor/system")).toBe(false);
  });

  it("don't wait for a server that fails to give its own", async () => {
    installFakeServer({
      ...routes,
      "GET /nodes/far/monitor/system": withStatus(503, {
        error: { code: "node_unreachable", message: "far can't be reached." },
      }),
    });
    renderApp("/");

    const list = within(await servers());
    expect(await list.findByRole("meter", { name: "CPU, edge" })).toBeTruthy();
    const row = within(list.getByRole("button", { name: "far" }).closest("li") as HTMLElement);
    expect(await row.findByText("Readings unavailable")).toBeTruthy();
  });

  it("become those of one server, with their curves, once it is chosen", async () => {
    const server = installFakeServer(routes);
    renderApp("/");

    fireEvent.click(within(await servers()).getByRole("button", { name: "edge" }));

    expect(await screen.findByRole("region", { name: "Server readings" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Readings of every server" })).toBeNull();
    await waitFor(() => expect(asked(server, "/nodes/edge/monitor/system/history")).toBe(true));
    expect(screen.getByRole("button", { name: "Node shown: edge" })).toBeTruthy();
  });

  it("can be those of the main server alone", async () => {
    installFakeServer(routes);
    renderApp("/");

    fireEvent.click(within(await servers()).getByRole("button", { name: "Main server" }));

    expect(await screen.findByRole("button", { name: "Node shown: Main server" })).toBeTruthy();
    expect(await screen.findByRole("meter", { name: "CPU" })).toBeTruthy();
  });

  it("stay as they were on a panel with its own server alone", async () => {
    installFakeServer({ ...routes, "GET /nodes": { nodes: [] } });
    renderApp("/");

    expect(await screen.findByRole("meter", { name: "CPU" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Readings of every server" })).toBeNull();
  });

  it("are for administrators, on one server as on several", async () => {
    const server = installFakeServer({
      ...routes,
      "GET /auth/session": { status: "signed-in", user: { ...SIGNED_IN.user, role: "member" } },
    });
    chooseNode("edge");
    renderApp("/");

    await screen.findByRole("heading", { name: "Overview" });
    expect(await screen.findByRole("button", { name: "Node shown: edge" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: /readings/i })).toBeNull();
    expect(asked(server, "/nodes/edge/monitor/system")).toBe(false);
  });
});
