// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type { ActionDetail, ProjectMovePlan } from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { installFakeServer, renderApp, resetApp, SIGNED_IN, withStatus } from "../../testing/appHarness";
import { managedNode, serviceOn, splitProject } from "../../testing/nodes";

afterEach(resetApp);

const GB = 1024 ** 3;
const MAIN = { label: "Lyon", place: null, closed: false, services: 1 };
const nodes = [managedNode(), managedNode({ id: "n2", name: "paris", closed: true, services: 0 })];

const plan = (overrides: Partial<ProjectMovePlan> = {}): ProjectMovePlan => ({
  from: "main",
  to: "edge",
  service: null,
  services: [
    { name: "db", type: "mysql", running: true, volumeBytes: 0 },
    { name: "back", type: "app", running: true, volumeBytes: 2 * GB },
  ],
  restarts: [],
  privateNetwork: { enabled: false, needed: false, turnsOn: false },
  volumeBytes: 2 * GB,
  freeBytes: 90 * GB,
  blockers: [],
  warnings: [],
  ...overrides,
});

const move: ActionDetail = {
  id: "m1",
  type: "project.move",
  title: "Move shop to edge",
  status: "running",
  phase: "move-copy",
  projectName: "shop",
  serviceName: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  startedAt: "2026-01-01T00:00:00.000Z",
  finishedAt: null,
  error: null,
  hasLog: true,
  actorEmail: null,
  origin: "session",
  originDetail: null,
  log: "Copying db\n",
  logTruncated: false,
  logSeq: 1,
};

const routes = {
  "GET /nodes": { main: MAIN, nodes },
  ...splitProject(),
  "GET /projects/shop/move": plan(),
  "POST /projects/shop/move": move,
  "GET /actions/m1": move,
};
const moving = { from: "main", to: "edge", actionId: "m1" };

async function openDialog() {
  fireEvent.click(await screen.findByRole("button", { name: "Move shop from Lyon" }));
  return within(await screen.findByRole("dialog", { name: "Move shop" }));
}

describe("moving a project to another server", () => {
  it("says what goes, asks for the project's name, then follows the move", async () => {
    const asked: string[] = [];
    const server = installFakeServer({
      ...routes,
      "GET /projects/shop/move": (_: unknown, url: URL) => {
        asked.push(url.search);
        return plan();
      },
    });
    renderApp("/servers");
    const dialog = await openDialog();

    expect(await dialog.findByText("db")).toBeTruthy();
    expect(dialog.getByText("MySQL")).toBeTruthy();
    expect(dialog.getByText("2.0 GB of files and data to copy. edge has 90 GB free.")).toBeTruthy();
    expect(dialog.getByText("If a step fails, everything runs on Lyon again as before.")).toBeTruthy();
    expect(asked).toEqual(["?from=main&to=edge"]);

    const submit = dialog.getByRole("button", { name: "Move to edge" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "shop" } });
    fireEvent.click(submit);
    await waitFor(() =>
      expect(server.calls).toContainEqual({
        method: "POST",
        path: "/projects/shop/move",
        body: { from: "main", to: "edge", confirm: "shop" },
      }),
    );
    const log = within(await screen.findByRole("dialog", { name: "Move to another server" }));
    expect(log.getByText("Copying the data")).toBeTruthy();
    expect(await log.findByText(/Copying db/)).toBeTruthy();

    // The row it was asked from is on the other server by the end, and what is being read stays there.
    const [project] = routes["GET /projects"].projects;
    server.set({
      "GET /projects": { projects: [{ ...project, services: [serviceOn("edge", "back")] }] },
      "GET /actions/m1": { ...move, status: "succeeded", finishedAt: "2026-01-01T00:01:00.000Z" },
    });
    expect(await log.findByText("Succeeded", undefined, { timeout: 4_000 })).toBeTruthy();
    const everywhere = { hidden: true } as const;
    await waitFor(
      () => expect(screen.queryByRole("button", { ...everywhere, name: "Move shop from Lyon" })).toBeNull(),
      { timeout: 8_000 },
    );
    expect(screen.getByRole("button", { ...everywhere, name: "Move shop from edge" })).toBeTruthy();
    expect(log.getByText(/Copying db/)).toBeTruthy();
  }, 15_000);

  it("offers nothing to confirm while something stands in the way, and checks again", async () => {
    const server = installFakeServer({
      ...routes,
      "GET /projects/shop/move": plan({
        blockers: [
          { code: "database_stopped", service: "db", message: "", params: {} },
          { code: "unsettled", service: "back", message: "", params: { status: "failing" } },
          { code: "busy", service: null, message: "", params: { action: "service.deploy" } },
        ],
        warnings: [{ code: "web_tools", service: "db", message: "", params: {} }],
      }),
    });
    renderApp("/servers");
    const dialog = await openDialog();

    const alert = within(await dialog.findByRole("alert"));
    expect(alert.getByText("db is stopped, so its data can't be read. Start it.")).toBeTruthy();
    expect(alert.getByText("back has to be running or stopped. Its state: Failing.")).toBeTruthy();
    expect(
      alert.getByText("Something is under way in this project (Deployment). Wait until it has ended."),
    ).toBeTruthy();
    expect(dialog.queryByRole("textbox")).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Move to edge" }));
    expect(server.calls.some(({ method }) => method === "POST")).toBe(false);

    const processors = { oldProcessor: "arm64", newProcessor: "x86_64" };
    server.set({
      "GET /projects/shop/move": plan({
        warnings: [
          { code: "port", service: "db", message: "", params: { port: "3306" } },
          { code: "processor", service: null, message: "", params: processors },
          { code: "emulated", service: "back", message: "", params: processors },
        ],
      }),
    });
    fireEvent.click(dialog.getByRole("button", { name: "Check again" }));
    expect(
      await dialog.findByText("Port 3306 will open on the other server, and no longer on this one."),
    ).toBeTruthy();
    expect(
      dialog.getByText(
        "The processor changes, from arm64 to x86_64. What is built from code is built again for the new one.",
      ),
    ).toBeTruthy();
    expect(
      dialog.getByText(
        "The image of back is only made for arm64. The move gives the other server an emulator for it: it will run, more slowly.",
      ),
    ).toBeTruthy();
    expect(dialog.queryByRole("alert")).toBeNull();
    expect(dialog.getByRole("textbox")).toBeTruthy();
  });

  it("falls back on the server's own words for a reason it doesn't know", async () => {
    installFakeServer({
      ...routes,
      "GET /projects/shop/move": withStatus(503, {
        error: {
          code: "node_unreachable",
          message: "edge can't be reached.",
          params: { node: "edge" },
        },
      }),
    });
    renderApp("/servers");
    const dialog = await openDialog();
    expect(await dialog.findByText(/edge can't be reached right now/)).toBeTruthy();
    expect(dialog.queryByRole("textbox")).toBeNull();
  });

  it("says when no other server takes anything", async () => {
    const server = installFakeServer({
      ...routes,
      "GET /nodes": { main: MAIN, nodes: [managedNode({ status: "unreachable" })] },
    });
    renderApp("/servers");
    const dialog = await openDialog();
    expect(dialog.getByText("No other server takes new services right now.")).toBeTruthy();
    expect(server.calls.some(({ path }) => path === "/projects/shop/move")).toBe(false);
  });

  it("tells wherever the project is shown that it is on its way", async () => {
    const project = { ...routes["GET /projects/shop"], moving };
    installFakeServer({
      ...routes,
      "GET /projects": { projects: [project], viewer: { admin: true, canCreate: true } },
      "GET /projects/shop": project,
    });
    const app = renderApp("/projects/shop");
    expect(await screen.findByText("shop is on its way to edge")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Follow the move" }));
    expect(await screen.findByRole("dialog", { name: "Move to another server" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    await app.router.navigate({ to: "/servers" });
    const main = within(await screen.findByRole("region", { name: "Lyon" }));
    expect(await main.findByRole("button", { name: "On its way to edge" })).toBeTruthy();
    expect(main.queryByRole("button", { name: /^Move shop/ })).toBeNull();
  });

  it("is in the project's settings, once for each server that has something of it", async () => {
    installFakeServer(routes);
    renderApp("/projects/shop/settings");
    expect(await screen.findByRole("button", { name: "Move shop from Lyon" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Move shop from edge" })).toBeTruthy();
    expect(screen.getAllByText(/^1 service on /).map(({ textContent }) => textContent)).toEqual([
      "1 service on Lyon",
      "1 service on edge",
    ]);
  });

  it("is for administrators, on a panel that has another server", async () => {
    const member = { ...SIGNED_IN, user: { ...SIGNED_IN.user, role: "member", hostAdmin: false } };
    installFakeServer({ ...routes, "GET /auth/session": member });
    renderApp("/servers");
    expect(await screen.findByRole("region", { name: "Lyon" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Move shop/ })).toBeNull();
    resetApp();

    installFakeServer({
      ...routes,
      ...splitProject([serviceOn(null, "back")]),
      "GET /nodes": { main: MAIN, nodes: [] },
    });
    renderApp("/projects/shop/settings");
    expect(await screen.findByRole("heading", { name: "Duplicate" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Move shop/ })).toBeNull();
  });
});
