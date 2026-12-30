// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type { ActionEntry, ManagedNode, NodeUpdate, StrayService } from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  expectLocation,
  type FakeRoute,
  installFakeServer,
  renderApp,
  resetApp,
  withStatus,
} from "../../testing/appHarness";
import { managedNode } from "../../testing/nodes";
import { builderOf } from "../images/testing";

afterEach(resetApp);

const COMMAND = "curl -fsSL https://example.com/install.sh | sudo bash -s -- --join 'https://p/join/x#code'";
const waiting = managedNode({
  name: "front",
  id: "n2",
  status: "waiting",
  services: 0,
  version: null,
  lastSeenAt: null,
  details: {
    problem: null,
    address: null,
    port: null,
    hostKeys: [],
    system: null,
    visitors: null,
    update: null,
    strays: [],
    credentials: { github: null, destinations: [] },
    commandExpiresAt: "2099-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
  },
});

const open = (nodes: ManagedNode[], routes: FakeRoute = {}) => {
  const server = installFakeServer({
    "GET /nodes": { nodes },
    "GET /server/nodes": { nodes: [] },
    "GET /projects": { projects: [], viewer: { admin: true, canCreate: true } },
    "GET /private-network": { servers: [], links: [] },
    ...routes,
  });
  return { server, app: renderApp("/settings/server/nodes") };
};

const purposeOf = (purpose: "production" | null) => ({
  purpose,
  protection: purpose !== "production",
  domains: [],
  protectedCount: 0,
  totalCount: 0,
  problems: [],
  confirmation: "PUBLIC 0",
});

const menu = async (name: string, item: string) => {
  fireEvent.keyDown(await screen.findByRole("button", { name: `What to do with ${name}` }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
};

const problemOf = (code: string, status: ManagedNode["status"] = "unreachable") => {
  const node = managedNode({ status });
  return {
    ...node,
    details: { ...node.details, problem: { code, detail: "said by ssh" } },
  } as ManagedNode;
};

describe("a server that lets no visitors in", () => {
  const withVisitors = (
    visitors: "link" | "none" | "direct",
    status: ManagedNode["status"] = "connected",
  ) => {
    const node = managedNode({ status });
    return { ...node, details: { ...node.details, visitors } } as ManagedNode;
  };

  it("says how they get to its sites, or that they don't", async () => {
    open([withVisitors("link")]);
    expect(await screen.findByText(/^Its port 443 doesn't answer this panel's server, so/)).toBeTruthy();
    resetApp();
    open([withVisitors("none")]);
    expect(await screen.findByText(/can't reach its sites: its proxy doesn't answer/)).toBeTruthy();
  });

  it("says nothing of it when they go straight, or when the server is away", async () => {
    open([withVisitors("direct"), { ...withVisitors("none", "unreachable"), id: "n2", name: "away" }]);
    expect(await screen.findByText("away")).toBeTruthy();
    expect(screen.queryByText(/port 443|its proxy/)).toBeNull();
  });
});

describe("adding a node", () => {
  it("asks for a name, gives the command and follows the server as it joins", async () => {
    const { server, app } = open([], {
      "POST /nodes": { node: waiting, command: COMMAND, expiresAt: "2099-01-01T00:00:00.000Z" },
    });
    expect(await screen.findByText("No node yet")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Add a node" }));
    const form = within(await screen.findByRole("dialog"));
    fireEvent.change(form.getByLabelText("Name"), { target: { value: "Front" } });
    fireEvent.click(form.getByRole("button", { name: "Get the command" }));
    expect(await form.findByText(/^Use lowercase letters/)).toBeTruthy();
    expect(server.calls.some(({ method }) => method === "POST")).toBe(false);

    server.set({ "GET /nodes": { nodes: [waiting] } });
    fireEvent.change(form.getByLabelText("Name"), { target: { value: "front" } });
    fireEvent.click(form.getByRole("button", { name: "Get the command" }));

    expect(await screen.findByText(COMMAND)).toBeTruthy();
    expect(server.calls.find(({ method }) => method === "POST")?.body).toEqual({ name: "front" });
    expect(await screen.findByText("Waiting for the server")).toBeTruthy();

    server.set({
      "GET /nodes": { nodes: [managedNode({ id: "n2", name: "front" })] },
      "GET /nodes/front/server-purpose": purposeOf(null),
    });
    await app.queryClient.refetchQueries({ queryKey: ["nodes"] });
    expect(await screen.findByText("front is connected")).toBeTruthy();

    // Its sites are closed until somebody says what it is for.
    fireEvent.click(await screen.findByRole("button", { name: "Choose its role" }));
    await expectLocation(app, "/settings/server/purpose");
    expect(await screen.findByRole("dialog", { name: "What is front for?" })).toBeTruthy();
  });

  it("asks nothing about the role of a server that joins again with one", async () => {
    const away = problemOf("no_answer");
    const { server, app } = open([away], {
      "POST /nodes/edge/join": { node: away, command: COMMAND, expiresAt: "2099-01-01T00:00:00.000Z" },
      "GET /nodes/edge/server-purpose": purposeOf("production"),
    });
    await menu("edge", "New command");
    expect(await screen.findByText(COMMAND)).toBeTruthy();

    server.set({ "GET /nodes": { nodes: [managedNode()] } });
    await app.queryClient.refetchQueries({ queryKey: ["nodes"] });
    expect(await screen.findByText("edge is connected")).toBeTruthy();
    await waitFor(() =>
      expect(server.calls.some(({ path }) => path === "/nodes/edge/server-purpose")).toBe(true),
    );
    expect(screen.queryByRole("button", { name: "Choose its role" })).toBeNull();
  });

  it("shows the server's word on a name that is taken", async () => {
    open([managedNode()], {
      "POST /nodes": withStatus(409, {
        error: { code: "node_exists", message: "Taken.", fields: { name: "Taken" } },
      }),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Add a node" }));
    const form = within(await screen.findByRole("dialog"));
    fireEvent.change(form.getByLabelText("Name"), { target: { value: "edge" } });
    fireEvent.click(form.getByRole("button", { name: "Get the command" }));

    await waitFor(() => expect(form.getByLabelText("Name").getAttribute("aria-invalid")).toBe("true"));
  });
});

describe("the list of nodes", () => {
  it("tells a node that waits for its command from one that answers", async () => {
    open([managedNode({ services: 3 }), waiting]);

    const row = (await screen.findByText("edge", { selector: "li span" })).closest("li") as HTMLElement;
    expect(within(row).getByText("Connected")).toBeTruthy();
    expect(within(row).getByText("3 services")).toBeTruthy();
    const other = screen.getByText("front", { selector: "li span" }).closest("li") as HTMLElement;
    expect(within(other).getByText("Waiting for its command")).toBeTruthy();
    expect(within(other).getByText(/^The command works until/)).toBeTruthy();
  });

  it.each([
    ["no_answer", "The server doesn't answer", "Reconnect now"],
    ["identity_changed", "The server has another SSH identity", "New command"],
    ["key_refused", "The server refuses this panel's key", "New command"],
    ["engine_silent", "Opsifier doesn't answer on this server", "Reconnect now"],
  ])("says what is wrong and what to do about it: %s", async (code, title, action) => {
    open([problemOf(code, code === "identity_changed" ? "blocked" : "unreachable")]);

    expect(await screen.findByText(title)).toBeTruthy();
    expect(screen.getByText("said by ssh")).toBeTruthy();
    expect(screen.getByRole("button", { name: action })).toBeTruthy();
  });

  describe("with services this panel leaves out", () => {
    const stray = (projectName: string, name: string, reason: StrayService["reason"]) => ({
      projectName,
      name,
      reason,
    });
    const running = (...strays: StrayService[]): ManagedNode => {
      const node = managedNode();
      return { ...node, details: { ...(node.details as NonNullable<ManagedNode["details"]>), strays } };
    };

    it("names them, and says what to do about each", async () => {
      open([
        running(
          stray("shop", "web", "no_project"),
          stray("shop", "db", "no_project"),
          stray("blog", "web", "not_brought"),
          stray("docs", "site", "name_taken"),
        ),
      ]);
      expect(await screen.findByText("4 services of this server aren't shown")).toBeTruthy();
      expect(screen.getByText(/that nobody brought to this panel: blog and shop\./)).toBeTruthy();
      expect(screen.getByText(/a service of the same name: docs\/site\./)).toBeTruthy();
    });

    it("names the first ones only when there are many", async () => {
      open([
        running(...Array.from({ length: 300 }, (_, index) => stray(`p${index + 100}`, "web", "no_project"))),
      ]);
      expect(await screen.findByText(/p110, p111, and 288 more\./)).toBeTruthy();
      expect(screen.queryByText(/p112/)).toBeNull();
    });

    it("brings in the projects a person chooses, and no other", async () => {
      const { server } = open(
        [
          running(
            stray("shop", "web", "no_project"),
            stray("shop", "db", "no_project"),
            stray("blog", "news", "not_brought"),
          ),
        ],
        { "POST /nodes/edge/projects": managedNode() },
      );
      fireEvent.click(await screen.findByRole("button", { name: "Bring in" }));
      const dialog = within(await screen.findByRole("dialog"));
      expect(dialog.getByText("db and web. Its project is created here, with no variable yet.")).toBeTruthy();
      expect(dialog.getByText(/^news\. This panel already has a project of this name/)).toBeTruthy();
      expect(dialog.getByRole("button", { name: "Bring in" }).getAttribute("aria-disabled")).toBe("true");

      fireEvent.click(dialog.getByRole("checkbox", { name: "blog" }));
      fireEvent.click(dialog.getByRole("button", { name: "Bring in" }));
      expect(await screen.findByText("blog is managed from here now.")).toBeTruthy();
      const sent = server.calls.find(({ path }) => path === "/nodes/edge/projects");
      expect(sent?.body).toEqual({ projects: ["blog"] });
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("can bring in nothing from a server out of reach", async () => {
      open([{ ...running(stray("shop", "web", "no_project")), status: "unreachable" }]);
      expect(await screen.findByText("1 service of this server isn't shown")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Bring in" })).toBeNull();
    });
  });

  it("tries again on demand", async () => {
    const { server } = open([problemOf("no_answer")], { "POST /nodes/edge/reconnect": managedNode() });
    fireEvent.click(await screen.findByRole("button", { name: "Reconnect now" }));

    await waitFor(() => expect(server.calls.some(({ path }) => path === "/nodes/edge/reconnect")).toBe(true));
  });
});

const onVersion = (version: string, update: Partial<NodeUpdate>): ManagedNode => {
  const node = managedNode({ version, current: false });
  return {
    ...node,
    details: {
      ...(node.details as NonNullable<ManagedNode["details"]>),
      update: { state: "pending", version: "1.1.0", actionId: null, error: null, ...update },
    },
  };
};

const updating: ActionEntry = {
  id: "a1",
  type: "panel.update",
  title: "Update Opsifier to 1.1.0",
  status: "failed",
  phase: null,
  projectName: null,
  serviceName: null,
  actorEmail: null,
  origin: "system",
  originDetail: null,
  hasLog: true,
  node: "edge",
  createdAt: "2026-01-01T00:00:00.000Z",
  startedAt: "2026-01-01T00:00:00.000Z",
  finishedAt: "2026-01-01T00:01:00.000Z",
  error: "It did not start.",
};

describe("a node of another version", () => {
  it("says that its turn comes, what it can't do until then, and lets one not wait", async () => {
    const { server } = open([onVersion("1.0.0", {})], { "POST /nodes/edge/update": updating });

    expect(await screen.findByText("On Opsifier 1.0.0")).toBeTruthy();
    expect(
      screen.getByText(/^It goes to 1\.1\.0, the panel's version, by itself.*but not changed\.$/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Update now" }));

    await waitFor(() => expect(server.calls.some(({ path }) => path === "/nodes/edge/update")).toBe(true));
  });

  it("offers nothing to press while it is at it, or away", async () => {
    open([
      onVersion("1.0.0", { state: "running" }),
      { ...onVersion("1.0.0", {}), id: "n2", name: "far", status: "unreachable" },
    ]);

    expect(await screen.findByText("Going from Opsifier 1.0.0 to 1.1.0")).toBeTruthy();
    expect(screen.getByText("On Opsifier 1.0.0")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
  });

  it("says why it stayed on its version, shows the log, and tries again", async () => {
    const { server } = open(
      [onVersion("1.0.0", { state: "failed", actionId: "a1", error: "Swarm went back to 1.0.0." })],
      {
        "GET /actions/a1": { ...updating, log: "Pulling the image", logTruncated: false, logSeq: 1 },
        "POST /nodes/edge/update": updating,
      },
    );

    expect(await screen.findByText("Still on Opsifier 1.0.0")).toBeTruthy();
    expect(screen.getByText("Swarm went back to 1.0.0.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "See the log" }));
    expect(await screen.findByText(/Pulling the image/)).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));

    await waitFor(() => expect(server.calls.some(({ path }) => path === "/nodes/edge/update")).toBe(true));
  });

  it("goes back with its panel, and says what that loses first", async () => {
    const { server } = open([onVersion("1.2.0", { state: "ahead" })], {
      "GET /nodes/edge/system/update": {
        activeVersion: "1.2.0",
        managed: true,
        deployedImage: null,
        latest: null,
        updateAvailable: false,
        checkedAt: null,
        checkError: null,
        checksEnabled: false,
        inProgress: null,
        last: null,
        rollback: { version: "1.1.0", restoresData: true, savedAt: "2026-01-01T00:00:00.000Z" },
      },
      "POST /nodes/edge/system/update/rollback": { ...updating, type: "panel.rollback", status: "queued" },
    });

    expect(await screen.findByText("On Opsifier 1.2.0, newer than this panel")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Go back to 1.1.0" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText("Take edge back to version 1.1.0")).toBeTruthy();
    expect(dialog.getByText(/what was changed there since then is lost/)).toBeTruthy();
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "rollback" } });
    fireEvent.click(dialog.getByRole("button", { name: "Go back" }));

    await waitFor(() =>
      expect(server.calls.find(({ path }) => path === "/nodes/edge/system/update/rollback")?.body).toEqual({
        confirm: "rollback",
      }),
    );
  });

  it("is only said to have another version when nobody can tell which comes first", async () => {
    const node = managedNode({ version: "custom", current: false });
    open([node]);

    expect(await screen.findByText("On Opsifier custom, not the panel's version")).toBeTruthy();
  });
});

describe("removing a node", () => {
  it("asks for its name, then says what is left to do on the server", async () => {
    const { server } = open([managedNode()], {
      "DELETE /nodes/edge": { keyRemoved: false, leaveCommand: "sudo bash install.sh --leave" },
    });
    await menu("edge", "Remove");
    const dialog = within(await screen.findByRole("dialog"));
    const confirm = dialog.getByRole("button", { name: "Remove the node" });
    expect(confirm.hasAttribute("disabled") || confirm.getAttribute("aria-disabled") === "true").toBe(true);
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "edge" } });
    fireEvent.click(dialog.getByRole("button", { name: "Remove the node" }));

    expect(await screen.findByText("sudo bash install.sh --leave")).toBeTruthy();
    expect(screen.getByText(/this panel's key is still on it/)).toBeTruthy();
    expect(server.calls.find(({ method }) => method === "DELETE")?.body).toEqual({ confirm: "edge" });
  });

  it("says who builds the images from then on, and how many wait for another server", async () => {
    open([managedNode()], {
      "GET /image-builders": {
        items: [
          builderOf({ server: "edge", isDefault: true, heir: "main", images: 2 }),
          builderOf({ server: "main", isDefault: false }),
        ],
      },
    });
    await menu("edge", "Remove");
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      await dialog.findByText(
        /The images that name no server are then built by .+\. 2 images are built there and nowhere else/,
      ),
    ).toBeTruthy();
  });

  it("says when nothing is left to build with", async () => {
    open([managedNode()], {
      "GET /image-builders": { items: [builderOf({ server: "edge", isDefault: true, images: 0 })] },
    });
    await menu("edge", "Remove");
    const dialog = within(await screen.findByRole("dialog"));
    expect(await dialog.findByText(/No server builds images any more/)).toBeTruthy();
    expect(dialog.queryByText(/nowhere else/)).toBeNull();
  });
});
