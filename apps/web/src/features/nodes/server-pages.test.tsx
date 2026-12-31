// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type { OverviewDomain } from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeServer, installFakeServer, renderApp, resetApp } from "../../testing/appHarness";
import { managedNode, splitProject } from "../../testing/nodes";
import { chooseNode } from "./chosen";

afterEach(resetApp);

const NODES = { "GET /nodes": { nodes: [managedNode()] } };
const asked = (server: FakeServer, part: string) =>
  [...new Set(server.calls.map(({ path }) => path))].filter((path) => path.includes(part));

describe("the pages about one server", () => {
  it.each([
    ["/monitor", "/monitor/system"],
    ["/settings/server/general", "/server/overview"],
    ["/settings/server/certificates", "/certificates"],
    ["/settings/server/monitoring", "/settings/monitoring"],
    ["/settings/server/backup", "/server/backup"],
  ])("%s asks the node shown, and it alone", async (page, path) => {
    chooseNode("edge");
    const server = installFakeServer(NODES);
    renderApp(page);

    await waitFor(() => expect(asked(server, path)).toContain(`/nodes/edge${path}`));
    expect(asked(server, path)).not.toContain(path);
  });

  it("shows the panel's own server while all of them are chosen, and can go to another", async () => {
    const server = installFakeServer(NODES);
    renderApp("/monitor");

    const scope = await screen.findByRole("combobox", { name: "Server" });
    expect(scope.textContent).toBe("Main server");
    await waitFor(() => expect(asked(server, "/monitor/system")).toContain("/monitor/system"));

    fireEvent.keyDown(scope, { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: "edge" }));
    await waitFor(() => expect(asked(server, "/monitor/system")).toContain("/nodes/edge/monitor/system"));
  });
});

describe("the room for ephemeral projects", () => {
  const gate = (enabled: boolean) => ({
    settings: { enabled, memoryPercent: 80, cpuPercent: 80, diskPercent: 80 },
    readings: { readAt: null, memoryPercent: null, cpuPercent: null, diskPercent: null },
    refusal: null,
  });

  it("is a choice made on each server, off on a node until somebody makes it", async () => {
    chooseNode("edge");
    const server = installFakeServer({
      ...NODES,
      "GET /server/capacity-gate": gate(true),
      "GET /nodes/edge/server/capacity-gate": gate(false),
      "PUT /nodes/edge/server/capacity-gate": gate(true),
    });
    renderApp("/settings/server/general");

    const hold = await screen.findByRole("switch", {
      name: /^Hold ephemeral projects back when the server is busy/,
    });
    expect(hold.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText(/Nothing is held back here until you turn it on\./)).toBeTruthy();

    fireEvent.click(hold);
    fireEvent.click(within(hold.closest("form") as HTMLElement).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(server.calls.find(({ method }) => method === "PUT")).toEqual({
        method: "PUT",
        path: "/nodes/edge/server/capacity-gate",
        body: { enabled: true, memoryPercent: 80, cpuPercent: 80, diskPercent: 80 },
      }),
    );
  });
});

describe("the figures of a server that is away", () => {
  it("are not waited for: the page says why there are none", async () => {
    chooseNode("edge");
    installFakeServer({ "GET /nodes": { nodes: [managedNode({ status: "unreachable" })] } });
    renderApp("/monitor");

    expect(
      await screen.findByText("edge can't be reached, so there is nothing to show right now."),
    ).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "Services" })).toBeNull();
  });
});

describe("the protection of the sites", () => {
  const purpose = (protectedCount: number) => ({
    purpose: "staging",
    protection: true,
    domains: [],
    protectedCount,
    totalCount: 2,
    problems: [],
    confirmation: "PUBLIC 2",
  });

  it("puts a site left open on a node before everything else", async () => {
    installFakeServer({
      ...NODES,
      "GET /server-purpose": purpose(2),
      "GET /nodes/edge/server-purpose": purpose(1),
    });
    renderApp("/");

    const warning = await screen.findByRole("link", { name: /edge · Staging/ });
    fireEvent.click(warning);
    expect(await screen.findByRole("button", { name: "Node shown: edge" })).toBeTruthy();
  });

  it("tells of the panel's own server when nothing is open", async () => {
    installFakeServer({
      ...NODES,
      "GET /server-purpose": purpose(2),
      "GET /nodes/edge/server-purpose": purpose(2),
    });
    renderApp("/");

    expect(await screen.findByRole("link", { name: /Main server · Staging/ })).toBeTruthy();
  });
});

describe("the domains of several servers", () => {
  const domain = (id: string, node: string | null): OverviewDomain => ({
    destination: "custom",
    id,
    host: `${id}.example.com`,
    path: "/",
    stripPath: false,
    https: true,
    url: `https://${id}.example.com/`,
    servers: [{ url: "http://10.0.0.9:8080", weight: 1 }],
    certificateResolver: null,
    wildcard: false,
    middlewares: [],
    tls: "issued",
    node,
  });
  const overview = (available = true, visitors: string | null = "direct") => ({
    ...NODES,
    ...splitProject(),
    "GET /domains": {
      domains: [domain("shop", null), ...(available ? [domain("blog", "edge")] : [])],
      serverIp: "203.0.113.10",
      nodes: [{ name: "edge", serverIp: "203.0.113.7", available, visitors }],
      managedProjects: null,
    },
  });

  it("says which server each one is on, and where its DNS must point", async () => {
    installFakeServer(overview());
    renderApp("/domains");

    const list = within(await screen.findByRole("main"));
    const row = (await list.findByText("https://blog.example.com/")).closest("li, tr") as HTMLElement;
    expect(within(row).getByTitle("On edge")).toBeTruthy();
    expect(list.getByText("203.0.113.7")).toBeTruthy();
    expect(list.getByText("203.0.113.10")).toBeTruthy();
    expect(list.getByText(/^A name that leads to the panel's server works for all of them/)).toBeTruthy();
  });

  it("changes a custom domain where it is", async () => {
    const server = installFakeServer({ ...overview(), "DELETE /nodes/edge/domains/custom/blog": {} });
    renderApp("/domains");
    const list = within(await screen.findByRole("main"));
    const row = (await list.findByText("https://blog.example.com/")).closest("li, tr") as HTMLElement;

    fireEvent.click(within(row).getByRole("button", { name: "Remove" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: /Remove|Delete/ }));
    await waitFor(() =>
      expect(server.calls.filter(({ method }) => method === "DELETE").map(({ path }) => path)).toEqual([
        "/nodes/edge/domains/custom/blog",
      ]),
    );
  });

  it("says whose domains are missing while a node is away", async () => {
    installFakeServer(overview(false));
    renderApp("/domains");

    expect(await screen.findByText(/^edge can't be reached: its domains are missing/)).toBeTruthy();
  });

  it("shows only those of the node chosen", async () => {
    chooseNode("edge");
    installFakeServer(overview());
    renderApp("/domains");

    expect(await screen.findByText("https://blog.example.com/")).toBeTruthy();
    expect(screen.queryByText("https://shop.example.com/")).toBeNull();
    const advice = screen.getByText(/203\.0\.113\.7/).textContent;
    expect(advice).toContain("203.0.113.10 works as well: the panel's server passes visitors on.");
  });

  it("sends names to the panel's server for a node that lets no visitors in", async () => {
    chooseNode("edge");
    installFakeServer(overview(true, "link"));
    renderApp("/domains");

    const advice = (await screen.findByText(/^DNS records must point at/)).textContent;
    expect(advice).toContain("point at 203.0.113.10,");
    expect(advice).toContain(
      "edge doesn't answer on port 443, so the panel's server passes its visitors on.",
    );
    expect(screen.queryByText(/203\.0\.113\.7/)).toBeNull();
  });
});
