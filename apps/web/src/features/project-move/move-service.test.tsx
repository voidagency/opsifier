// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type { ActionDetail, ProjectMovePlan } from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { installFakeServer, renderApp, resetApp, SIGNED_IN } from "../../testing/appHarness";
import { detailOn, managedNode, serviceOn, splitProject } from "../../testing/nodes";

afterEach(resetApp);

const MAIN = { label: "Lyon", place: null, closed: false, services: 2 };
const MB = 1024 ** 2;

const plan = (overrides: Partial<ProjectMovePlan> = {}): ProjectMovePlan => ({
  from: "main",
  to: "edge",
  service: "db",
  services: [{ name: "db", type: "postgres", running: true, volumeBytes: 40 * MB }],
  restarts: [{ service: "back", server: "main" }],
  privateNetwork: { enabled: false, needed: true, turnsOn: true },
  volumeBytes: 40 * MB,
  freeBytes: null,
  blockers: [],
  warnings: [
    {
      code: "private_network",
      service: null,
      message: "",
      params: { from: "main", fromPort: "51820", to: "edge", toPort: "51999" },
    },
    { code: "apart", service: "back", message: "", params: { other: "db", milliseconds: "11" } },
  ],
  ...overrides,
});

const move: ActionDetail = {
  id: "m1",
  type: "project.move",
  title: "Move db of shop to edge",
  status: "running",
  phase: "move-join",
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
  log: "The rest of shop reaches it at shop_db:5432\n",
  logTruncated: false,
  logSeq: 1,
};

const routes = {
  "GET /nodes": { main: MAIN, nodes: [managedNode()] },
  ...splitProject([serviceOn(null, "back"), serviceOn(null, "db", { type: "postgres" })]),
  "GET /projects/shop/services/db": detailOn(null, "db", { type: "postgres" }),
  "GET /projects/shop/services/back": detailOn(null, "back"),
  "GET /projects/shop/move": plan(),
  "POST /projects/shop/move": move,
  "GET /actions/m1": move,
};

const openMenu = async () =>
  fireEvent.pointerDown(await screen.findByRole("button", { name: "More actions" }), { button: 0 });

async function openDialog(service: string) {
  await openMenu();
  fireEvent.click(await screen.findByRole("menuitem", { name: "Move to another server" }));
  return within(await screen.findByRole("dialog", { name: `Move ${service}` }));
}

describe("moving one service to another server", () => {
  it("says what stops and what stays reachable, asks for its name, then follows the move", async () => {
    const server = installFakeServer(routes);
    renderApp("/projects/shop/postgres/db/");
    const dialog = await openDialog("db");

    expect(dialog.getByText(/^db goes from Lyon to another server/)).toBeTruthy();
    expect(await dialog.findByText(/^back \(on Lyon\) calls it: it stops meanwhile/)).toBeTruthy();
    expect(dialog.getByText("The other services of shop go on calling db by the same address.")).toBeTruthy();
    expect(dialog.getByText(/^The private network of this project is turned on\./).textContent).toContain(
      "UDP port 51999 of edge, or 51820 of Lyon, has to be open to the other server.",
    );
    expect(dialog.getByText(/^back and db will be on two servers.* about 11 ms more/)).toBeTruthy();

    const submit = dialog.getByRole("button", { name: "Move to edge" }) as HTMLButtonElement;
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "shop" } });
    expect(submit.disabled).toBe(true);
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "db" } });
    fireEvent.click(submit);
    await waitFor(() =>
      expect(server.calls).toContainEqual({
        method: "POST",
        path: "/projects/shop/move",
        body: { from: "main", to: "edge", service: "db", privateNetwork: true, confirm: "db" },
      }),
    );
    const log = within(await screen.findByRole("dialog", { name: "Move to another server" }));
    expect(log.getByText("Starting again what uses it")).toBeTruthy();
    expect(await log.findByText(/shop_db:5432/)).toBeTruthy();
  });

  it("asks again without the network, and lets nothing part that works together", async () => {
    const asked: Array<string | null> = [];
    const server = installFakeServer({
      ...routes,
      "GET /projects/shop/move": (_: unknown, url: URL) => {
        asked.push(url.searchParams.get("privateNetwork"));
        return url.searchParams.get("privateNetwork") === "true"
          ? plan()
          : plan({
              privateNetwork: { enabled: false, needed: true, turnsOn: false },
              warnings: [],
              blockers: [{ code: "private_network", service: null, message: "", params: {} }],
            });
      },
    });
    renderApp("/projects/shop/postgres/db/");
    const dialog = await openDialog("db");
    const connected = await dialog.findByRole("checkbox", {
      name: "Keep the services of shop connected across servers",
    });
    fireEvent.click(connected);

    const alert = within(await dialog.findByRole("alert"));
    expect(
      alert.getByText(
        "What moves and what stays call each other. Keep them connected across servers, or move them together.",
      ),
    ).toBeTruthy();
    expect(asked).toEqual(["true", "false"]);
    expect(dialog.queryByRole("textbox")).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Move to edge" }));
    expect(server.calls.some(({ method }) => method === "POST")).toBe(false);

    fireEvent.click(connected);
    expect(await dialog.findByRole("textbox")).toBeTruthy();
    expect(dialog.queryByRole("alert")).toBeNull();
  });

  it("doesn't ask about a network that is on already", async () => {
    installFakeServer({
      ...routes,
      "GET /projects/shop/move": plan({
        service: "back",
        services: [{ name: "back", type: "app", running: true, volumeBytes: 0 }],
        restarts: [],
        privateNetwork: { enabled: true, needed: true, turnsOn: false },
        warnings: [],
      }),
    });
    renderApp("/projects/shop/app/back");
    const dialog = await openDialog("back");
    expect(await dialog.findByText(/go on calling back by the same address/)).toBeTruthy();
    expect(dialog.queryByRole("checkbox")).toBeNull();
  });

  it("is said on the project's pages while it lasts", async () => {
    const project = {
      ...routes["GET /projects/shop"],
      moving: { from: "main", to: "edge", service: "db", actionId: "m1" },
    };
    installFakeServer({ ...routes, "GET /projects/shop": project });
    renderApp("/projects/shop");
    expect(await screen.findByText("db is on its way to edge")).toBeTruthy();
    expect(
      screen.getByText(
        "Nothing in shop can be changed until it is there. If a step fails, it runs on Lyon again as before.",
      ),
    ).toBeTruthy();
    resetApp();

    installFakeServer({ ...routes, "GET /projects/shop": project });
    renderApp("/projects/shop/settings");
    expect(await screen.findByRole("button", { name: "db on its way to edge" })).toBeTruthy();
  });

  it("is for administrators, on a panel that has another server", async () => {
    const member = { ...SIGNED_IN, user: { ...SIGNED_IN.user, role: "member", hostAdmin: false } };
    for (const without of [
      { "GET /auth/session": member },
      { "GET /nodes": { main: MAIN, nodes: [] } },
    ] as const) {
      installFakeServer({ ...routes, ...without });
      renderApp("/projects/shop/app/back");
      await openMenu();
      expect(await screen.findByRole("menuitem", { name: "Destroy service" })).toBeTruthy();
      expect(screen.queryByRole("menuitem", { name: "Move to another server" })).toBeNull();
      resetApp();
    }
  });
});
