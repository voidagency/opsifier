// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type { DirectServer, DirectSite } from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeRoute, installFakeServer, renderApp, resetApp } from "../../testing/appHarness";
import { managedNode } from "../../testing/nodes";
import { chooseNode } from "../nodes/chosen";

const site = (name: string, more: Partial<DirectSite> = {}): DirectSite => ({
  name,
  services: [{ project: "shop", service: "web" }],
  path: "panel",
  choice: null,
  obstacle: null,
  problem: null,
  ...more,
});
const serverWith = (more: Partial<DirectServer> = {}): DirectServer => ({
  node: "edge",
  on: false,
  address: "203.0.113.10",
  problem: null,
  password: "same",
  sites: [
    site("a.example.com"),
    site("b.example.com", { path: "direct", choice: "direct" }),
    site("c.example.net", { obstacle: "no_account" }),
  ],
  actionId: null,
  ...more,
});

const open = (server: DirectServer, routes: FakeRoute = {}) =>
  installFakeServer({
    "GET /nodes": { nodes: [managedNode()] },
    "GET /server/nodes": { nodes: [] },
    "GET /projects": { projects: [], viewer: { admin: true, canCreate: true } },
    "GET /direct-visitors": { servers: [server] },
    ...routes,
  });
const choose = async () => {
  renderApp("/settings/server/nodes");
  fireEvent.keyDown(await screen.findByRole("button", { name: "What to do with edge" }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Way of the visitors" }));
  const dialog = within(await screen.findByRole("dialog"));
  await dialog.findByRole("list", { name: "Sites of this server" });
  return dialog;
};
const isDisabled = (button: HTMLElement) => (button as HTMLButtonElement).disabled;

beforeEach(() => chooseNode(null));
afterEach(() => {
  chooseNode(null);
  resetApp();
});

describe("the way the visitors of a node take", () => {
  it("shows on its row, and for each of its sites", async () => {
    open(serverWith());
    const dialog = await choose();
    expect(screen.getByText("Visitors: 1 site of 3 straight to it")).toBeTruthy();
    expect(dialog.getByText(/^1 site of 3 is reached straight/)).toBeTruthy();
    const rows = dialog.getAllByRole("listitem").map((row) => row.textContent);
    expect(rows).toEqual([
      expect.stringContaining("Through the panel"),
      expect.stringContaining("Straight"),
      expect.stringContaining("no connected DNS account holds its domain"),
    ]);
    // Nothing can be done from here about the last one.
    expect(dialog.queryByRole("button", { name: /c\.example\.net/ })).toBeNull();
    expect(dialog.getByText(/asked for the same password as today/)).toBeTruthy();
  });

  it("changes for all of them, and back", async () => {
    const on = serverWith({ on: true, actionId: "act_1" });
    const server = open(serverWith(), { "PUT /direct-visitors/edge": { servers: [on] } });
    const dialog = await choose();
    expect(dialog.queryByRole("button", { name: "Bring all back through the panel" })).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Send 1 site straight" }));
    expect(await dialog.findByText(/^Names are being sent/)).toBeTruthy();
    expect(server.calls.find(({ method }) => method === "PUT")?.body).toEqual({ on: true });
    // One thing at a time.
    expect(isDisabled(dialog.getByRole("button", { name: "Bring all back through the panel" }))).toBe(true);
  });

  it("changes for one alone", async () => {
    const server = open(serverWith(), {
      "PUT /direct-visitors/edge/names/b.example.com": { servers: [serverWith()] },
    });
    const dialog = await choose();
    fireEvent.click(dialog.getByRole("button", { name: "Have b.example.com come through the panel again" }));
    await waitFor(() =>
      expect(server.calls.find(({ method }) => method === "PUT")?.body).toEqual({ direct: false }),
    );
  });

  it("never opens a site without its password unless somebody says so", async () => {
    const server = open(serverWith({ password: "lost" }), {
      "PUT /direct-visitors/edge": { servers: [serverWith({ on: true })] },
    });
    const dialog = await choose();
    const send = dialog.getByRole("button", { name: "Send 1 site straight" });
    expect(isDisabled(send)).toBe(true);
    expect(isDisabled(dialog.getByRole("button", { name: /^Send a\.example\.com/ }))).toBe(true);
    fireEvent.click(dialog.getByRole("checkbox", { name: "Open these sites without a password" }));
    fireEvent.click(send);
    await waitFor(() =>
      expect(server.calls.find(({ method }) => method === "PUT")?.body).toEqual({
        on: true,
        withoutPassword: true,
      }),
    );
  });

  it("says what keeps them on the panel's server", async () => {
    open(
      serverWith({
        problem: "https_closed",
        sites: [site("a.example.com", { problem: "edge does not show visitors the certificate." })],
      }),
    );
    const dialog = await choose();
    expect(dialog.getByText(/^Port 443 of 203\.0\.113\.10 doesn't answer/)).toBeTruthy();
    expect(dialog.getByText("edge does not show visitors the certificate.")).toBeTruthy();
  });
});
