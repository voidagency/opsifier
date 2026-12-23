// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type { ManagedNode, NodeCredentials, ServerBackupState, SourceSettings } from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeRoute, installFakeServer, renderApp, resetApp } from "../../testing/appHarness";
import { detailOn, managedNode, serviceOn } from "../../testing/nodes";
import { chooseNode } from "./chosen";

const HELD: NodeCredentials = {
  github: { login: "octo", given: false },
  destinations: [
    { id: "archive", name: "Archive", given: false },
    { id: "offsite", name: "Offsite", given: true },
  ],
};
const nodeWith = (credentials: NodeCredentials, overrides: Partial<ManagedNode> = {}): ManagedNode => {
  const node = managedNode(overrides);
  return { ...node, details: node.details === null ? null : { ...node.details, credentials } };
};
/** What somebody who is no administrator is told of a node. */
const forMember = managedNode({ details: null });

const open = (nodes: ManagedNode[], routes: FakeRoute = {}) =>
  installFakeServer({
    "GET /nodes": { nodes },
    "GET /server/nodes": { nodes: [] },
    "GET /projects": { projects: [], viewer: { admin: true, canCreate: true } },
    ...routes,
  });
const choose = async (item: string) => {
  fireEvent.keyDown(await screen.findByRole("button", { name: "What to do with edge" }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
  return within(await screen.findByRole("dialog"));
};
const box = (dialog: ReturnType<typeof within>, name: string) =>
  dialog.getByRole("checkbox", { name }) as HTMLInputElement;

beforeEach(() => chooseNode(null));
afterEach(() => {
  chooseNode(null);
  resetApp();
});

describe("what a node was given of this panel's own", () => {
  it("shows on its row, and is what is ticked from then on", async () => {
    const server = open([nodeWith(HELD)], { "PUT /nodes/edge/credentials": nodeWith(HELD) });
    renderApp("/settings/server/nodes");
    expect(await screen.findByText("Access given: Offsite")).toBeTruthy();

    const dialog = await choose("Give access");
    expect(box(dialog, "GitHub account octo").checked).toBe(false);
    expect(box(dialog, "Archive").checked).toBe(false);
    expect(box(dialog, "Offsite").checked).toBe(true);
    expect(dialog.getByText(/Whoever controls the server can read it there/)).toBeTruthy();
    fireEvent.click(box(dialog, "GitHub account octo"));
    fireEvent.click(box(dialog, "Archive"));
    expect(dialog.queryByText(/ stop, and need another destination/)).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.calls.find(({ method }) => method === "PUT")?.body).toEqual({
      github: true,
      destinations: ["offsite", "archive"],
    });
  });

  it("says what stops when it is taken back, and that a server out of reach keeps it", async () => {
    open([nodeWith(HELD, { status: "unreachable" })]);
    renderApp("/settings/server/nodes");
    const dialog = await choose("Give access");
    expect(dialog.queryByText(/keeps what you take back/)).toBeNull();
    fireEvent.click(box(dialog, "Offsite"));
    expect(dialog.getByText(/^The backups of this server that go to Offsite stop/)).toBeTruthy();
    expect(dialog.getByText(/keeps what you take back/)).toBeTruthy();
  });

  it("is nothing while the panel has nothing of its own", async () => {
    open([managedNode()]);
    renderApp("/settings/server/nodes");
    const dialog = await choose("Give access");
    expect(dialog.getByText(/^This panel has no GitHub account and no backup destination/)).toBeTruthy();
    expect(dialog.queryByRole("button", { name: "Save" })).toBeNull();
    fireEvent.click(dialog.getByText("Close"));
    await waitFor(() => expect(screen.queryByText(/^Access given/)).toBeNull());
  });

  it("is offered as soon as the server has joined", async () => {
    const none = { ...HELD, destinations: HELD.destinations.map((one) => ({ ...one, given: false })) };
    const server = open([nodeWith(none, { status: "unreachable" })], {
      "POST /nodes/edge/join": {
        node: nodeWith(none),
        command: "curl",
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
    });
    const app = renderApp("/settings/server/nodes");
    await choose("New command");
    server.set({ "GET /nodes": { nodes: [nodeWith(none)] } });
    await app.queryClient.refetchQueries({ queryKey: ["nodes"] });
    const dialog = within(await screen.findByRole("dialog", { name: "Run this on edge" }));
    expect(await dialog.findByText(/^It can use neither this panel's GitHub account/)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Give access" }));
    expect(await screen.findByRole("dialog", { name: "Access given to edge" })).toBeTruthy();
  });

  it("goes with the node when it is removed, or has to be changed when it can't be told", async () => {
    open([nodeWith(HELD)], {
      "DELETE /nodes/edge": { keyRemoved: false, leaveCommand: "sudo bash install.sh --leave" },
    });
    renderApp("/settings/server/nodes");
    const dialog = await choose("Remove");
    expect(dialog.getByText(/hands back the access it was given: Offsite\./)).toBeTruthy();
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "edge" } });
    fireEvent.click(dialog.getByRole("button", { name: "Remove the node" }));
    expect(await screen.findByText(/change those passwords and that token/)).toBeTruthy();
  });
});

describe("a service on a node that was not given something", () => {
  const WEB = "/projects/shop/services/web";
  const settings: SourceSettings = {
    source: null,
    build: null,
    sshPublicKey: null,
    sshKey: null,
    githubConfigured: false,
  };
  const github = {
    type: "github",
    repository: "octo/web",
    ref: "main",
    path: "/",
    autoDeploy: false,
  } as const;
  const openSource = async (nodes: ManagedNode[], on: string | null = "edge") => {
    open(nodes, {
      "GET /projects/shop": {
        name: "shop",
        createdAt: "2026-01-01T00:00:00.000Z",
        services: [serviceOn(on, "web")],
      },
      [`GET ${WEB}`]: detailOn(on, "web", { source: github }),
      [`GET ${WEB}/source`]: { ...settings, source: github },
    });
    renderApp("/projects/shop/app/web/source");
    await screen.findByText(/^Private repositories need a GitHub token/);
  };

  it("says that the account was not given, with the way to give it", async () => {
    await openSource([nodeWith(HELD)]);
    expect((await screen.findAllByText(/This panel's was not given to edge/)).length).toBe(2);
    const [link] = screen.getAllByRole<HTMLAnchorElement>("link", { name: "Give it in Settings" });
    expect(link?.getAttribute("href")).toBe("/settings/server/nodes");
    expect(screen.queryByRole("link", { name: "Add one in Settings" })).toBeNull();
  });

  it("says who can give it to somebody who can't", async () => {
    await openSource([forMember]);
    expect((await screen.findAllByText(/An administrator can give it/)).length).toBe(2);
    expect(screen.queryByRole("link", { name: "Give it in Settings" })).toBeNull();
  });

  it("sends to the settings for the account while the panel has none, and on its own server", async () => {
    await openSource([nodeWith({ github: null, destinations: [] })]);
    expect(screen.getAllByRole("link", { name: "Add one in Settings" }).length).toBe(2);
    resetApp();
    await openSource([nodeWith(HELD)], null);
    expect(screen.getAllByRole("link", { name: "Add one in Settings" }).length).toBe(2);
  });

  const openBackups = async (nodes: ManagedNode[], on: string | null = "edge") => {
    const DB = "/projects/shop/services/db";
    open(nodes, {
      [`GET ${DB}`]: detailOn(on, "db", { type: "postgres" }),
      [`GET ${DB}/backups`]: {
        timezone: "UTC",
        configs: [],
        backups: [],
        restores: [],
        defaultDatabase: "db",
        volumes: [],
      },
      [`GET ${DB}/backups/destinations`]: {
        options: [{ id: "local-disk", name: "Local Disk", kind: "local", offHost: false }],
      },
      [`GET ${DB}/backups/databases`]: { databases: ["db"] },
    });
    renderApp("/projects/shop/postgres/db/backups");
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
    return within(await screen.findByRole("dialog"));
  };

  it("names the destinations that are not offered there", async () => {
    const dialog = await openBackups([nodeWith(HELD)]);
    expect(await dialog.findByText(/Not given to edge: Archive\./)).toBeTruthy();
    expect(dialog.getByRole("link", { name: "Give access" }).getAttribute("href")).toBe(
      "/settings/server/nodes",
    );
  });

  it("says who chooses them to somebody who can't", async () => {
    const dialog = await openBackups([forMember]);
    expect(await dialog.findByText(/^An administrator chooses which/)).toBeTruthy();
  });

  it("says nothing of it on the panel's own server", async () => {
    const dialog = await openBackups([nodeWith(HELD)], null);
    await dialog.findByText("Destination");
    expect(dialog.queryByText(/Not given to/)).toBeNull();
  });

  it("says it for the backup of the whole server too", async () => {
    chooseNode("edge");
    const state: ServerBackupState = {
      enabled: false,
      providerId: null,
      time: "02:30",
      keepDaily: 14,
      keepWeekly: 8,
      keepMonthly: 6,
      keyCreated: false,
      lastRun: null,
      nextRunAt: null,
      destinations: [],
      repository: null,
      restore: null,
    };
    open([nodeWith(HELD)], { "GET /nodes/edge/server/backup": state });
    renderApp("/settings/server/backup");
    expect(await screen.findByText(/Not given to edge: Archive\./)).toBeTruthy();
  });
});
