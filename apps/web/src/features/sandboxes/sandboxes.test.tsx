// @vitest-environment jsdom
import "../../testing/browser-stubs";
import {
  defaultSandboxRules,
  type ProjectSummary,
  type Sandbox,
  type SandboxList,
  type SandboxModel,
} from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeRoute,
  installFakeServer,
  renderApp,
  resetApp,
  SIGNED_IN,
  withStatus,
} from "../../testing/appHarness";
import { managedNode } from "../../testing/nodes";

afterEach(resetApp);

const project = (name: string, more: Partial<ProjectSummary> = {}): ProjectSummary => ({
  name,
  createdAt: "2026-01-01T00:00:00.000Z",
  expiry: null,
  services: [],
  ...more,
});
const model = (name: string, more: Partial<SandboxModel> = {}): SandboxModel => ({
  project: name,
  memoryMb: 2048,
  cpus: 2,
  node: null,
  problem: null,
  ...more,
});
const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const sandbox = (n: number, more: Partial<Sandbox> = {}): Sandbox => ({
  id: `s${n}`,
  project: `shop-sandbox-${n}`,
  model: "shop",
  state: "ready",
  error: null,
  madeBy: "helper",
  createdAt: inHours(-1),
  expiresAt: inHours(3),
  endedAt: null,
  actionId: null,
  services: [],
  ...more,
});
const list = (more: Partial<SandboxList> = {}): SandboxList => ({
  rules: { ...defaultSandboxRules, on: true },
  held: 0,
  models: [],
  sandboxes: [],
  ...more,
});
const PROJECTS = [project("blog"), project("shop"), project("shop-sandbox-1", { sandboxOf: "shop" })];
const pages = (sandboxes: SandboxList, routes: FakeRoute = {}): FakeRoute => ({
  "GET /projects": { projects: PROJECTS, viewer: { admin: true, canCreate: true } },
  "GET /sandboxes": sandboxes,
  ...routes,
});
const PAGE = "/settings/server/sandboxes";
const type = (label: string, value: string, within_ = screen as Pick<typeof screen, "getByLabelText">) =>
  fireEvent.change(within_.getByLabelText(label), { target: { value } });
const press = (name: string, within_ = screen as Pick<typeof screen, "getByRole">) =>
  fireEvent.click(within_.getByRole("button", { name }));
const dialog = async () => within(await screen.findByRole("dialog"));

describe("the rules of sandboxes", () => {
  it("starts off, and sends only what was changed", async () => {
    const server = installFakeServer(
      pages(list({ rules: defaultSandboxRules }), { "PUT /sandboxes/settings": defaultSandboxRules }),
    );
    renderApp(PAGE);

    const turn = await screen.findByRole("switch", { name: "Let sandboxes be made on this panel" });
    expect(turn.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByRole("button", { name: "Make one" })).toBeNull();
    fireEvent.click(turn);
    type("At most, in hours", "72");
    press("Save");

    await waitFor(() =>
      expect(server.calls.find(({ method }) => method === "PUT")?.body).toEqual({ on: true, maxHours: 72 }),
    );
  });

  it("says what is wrong before it asks anything", async () => {
    const server = installFakeServer(pages(list()));
    renderApp(PAGE);
    await screen.findByLabelText("At once");

    type("At once", "21");
    type("Lasts, in hours", "30");
    press("Save");
    expect(await screen.findByText("A whole number from 1 to 20.")).toBeTruthy();
    expect(screen.getByText("No longer than the longest.")).toBeTruthy();

    type("At once", "1.5");
    type("Lasts, in hours", "4");
    press("Save");
    await waitFor(() => expect(screen.queryByText("No longer than the longest.")).toBeNull());
    expect(screen.getByText("A whole number from 1 to 20.")).toBeTruthy();
    expect(server.calls.some(({ method }) => method === "PUT")).toBe(false);
  });

  it("asks nothing when nothing changed", async () => {
    const server = installFakeServer(pages(list()));
    renderApp(PAGE);
    await screen.findByLabelText("At once");
    press("Save");
    expect(await screen.findByText("Nothing to save")).toBeTruthy();
    expect(server.calls.some(({ method }) => method === "PUT")).toBe(false);
  });
});

describe("what sandboxes are made of", () => {
  it("offers the projects that are neither chosen nor sandboxes themselves", async () => {
    let current = list({ models: [model("blog")] });
    const server = installFakeServer(
      pages(current, {
        "GET /sandboxes": () => current,
        "PUT /sandboxes/models/shop": () => {
          current = list({ models: [model("blog"), model("shop", { memoryMb: 512 })] });
          return model("shop", { memoryMb: 512 });
        },
      }),
    );
    renderApp(PAGE);
    fireEvent.click(await screen.findByRole("button", { name: "Add a project" }));
    const asked = await dialog();
    expect(asked.getByText(/All that a project holds is in each copy of it/)).toBeTruthy();

    press("Let it be copied", asked);
    expect(await asked.findAllByText("Pick a project")).toHaveLength(2);
    expect(server.calls.some(({ method }) => method === "PUT")).toBe(false);

    fireEvent.click(asked.getByRole("combobox", { name: "Project" }));
    const options = (await screen.findAllByRole("option")).map(({ textContent }) => textContent);
    expect(options).toEqual(["shop"]);
    fireEvent.click(screen.getByRole("option", { name: "shop" }));
    type("Memory, in MB", "512", asked);
    press("Let it be copied", asked);

    await waitFor(() =>
      expect(server.calls.find(({ method }) => method === "PUT")).toEqual({
        method: "PUT",
        path: "/sandboxes/models/shop",
        body: { memoryMb: 512, cpus: 2 },
      }),
    );
    expect(await screen.findByText("512 MB, 2 cores")).toBeTruthy();
  });

  it("changes the limits of one, and leaves it out once that is confirmed", async () => {
    const server = installFakeServer(
      pages(list({ models: [model("shop")] }), {
        "PUT /sandboxes/models/shop": model("shop"),
        "DELETE /sandboxes/models/shop": {},
      }),
    );
    renderApp(PAGE);
    fireEvent.click(await screen.findByRole("button", { name: "Limits of the copies of shop" }));
    const asked = await dialog();
    expect(asked.queryByRole("combobox")).toBeNull();
    type("Cores", "0", asked);
    press("Save", asked);
    expect(await asked.findByText("A number of cores, 0.1 at least.")).toBeTruthy();
    type("Cores", "0.5", asked);
    press("Save", asked);
    await waitFor(() =>
      expect(server.calls.find(({ method }) => method === "PUT")?.body).toEqual({
        memoryMb: 2048,
        cpus: 0.5,
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    press("Copy shop no more");
    const confirm = within(await screen.findByRole("dialog"));
    expect(server.calls.some(({ method }) => method === "DELETE")).toBe(false);
    press("Copy it no more", confirm);
    await waitFor(() =>
      expect(server.calls.find(({ method }) => method === "DELETE")?.path).toBe("/sandboxes/models/shop"),
    );
  });

  it("says why one can't be copied as it is, and never offers to make a sandbox of it", async () => {
    installFakeServer(pages(list({ models: [model("blog", { problem: "production" }), model("shop")] })));
    renderApp(PAGE);
    const row = within((await screen.findByRole("link", { name: "blog" })).closest("tr") as HTMLElement);
    expect(row.getByText("Can't be copied")).toBeTruthy();
    expect(row.getByText("One of its services is in production.")).toBeTruthy();

    press("Make one");
    const asked = await dialog();
    fireEvent.click(asked.getByRole("combobox", { name: "Copy of" }));
    expect((await screen.findAllByRole("option")).map(({ textContent }) => textContent)).toEqual(["shop"]);
  });
});

describe("the sandboxes there are", () => {
  it("says how each one stands, and removes one once that is confirmed", async () => {
    const server = installFakeServer(
      pages(
        list({
          sandboxes: [
            sandbox(3),
            sandbox(2, { state: "failed", error: "Its server is full.", endedAt: inHours(-0.5) }),
            sandbox(1, { state: "ending" }),
          ],
        }),
        { "DELETE /sandboxes/s3": sandbox(3, { state: "ending" }) },
      ),
    );
    renderApp(PAGE);
    const section = within(await screen.findByRole("region", { name: "The sandboxes there are" }));
    const rowOf = (n: number) => within(section.getByText(`shop-sandbox-${n}`).closest("tr") as HTMLElement);
    expect(rowOf(3).getByText("Ready")).toBeTruthy();
    expect(rowOf(3).getByText("in 3 hours")).toBeTruthy();
    expect(rowOf(2).getByText("Its server is full.")).toBeTruthy();
    // It is gone: there is no page left to open.
    expect(rowOf(2).queryByRole("link")).toBeNull();
    expect(rowOf(2).queryByRole("button")).toBeNull();
    expect(rowOf(1).getByText("Going")).toBeTruthy();
    expect(rowOf(1).queryByRole("button")).toBeNull();

    fireEvent.click(rowOf(3).getByRole("button", { name: "Remove shop-sandbox-3 now" }));
    const confirm = within(await screen.findByRole("dialog"));
    expect(confirm.getByText(/nothing of it can be brought back. shop stays as it is/)).toBeTruthy();
    expect(server.calls.some(({ method }) => method === "DELETE")).toBe(false);
    press("Remove it now", confirm);
    await waitFor(() =>
      expect(server.calls.find(({ method }) => method === "DELETE")?.path).toBe("/sandboxes/s3"),
    );
  });

  it("makes one by hand, and says why when it can't", async () => {
    const refusal = {
      error: {
        code: "sandbox_model_unfit",
        message: "shop can't be copied into a sandbox: its services are on several servers.",
        params: { project: "shop", problem: "outside", service: "web" },
      },
    };
    let answer: unknown = withStatus(409, refusal);
    const server = installFakeServer(
      pages(list({ models: [model("shop")] }), { "POST /sandboxes": () => answer }),
    );
    renderApp(PAGE);
    fireEvent.click(await screen.findByRole("button", { name: "Make one" }));
    const asked = await dialog();
    type("For how long, in hours", "25", asked);
    press("Make it", asked);
    expect(await asked.findByText("A whole number from 1 to 24.")).toBeTruthy();
    expect(server.calls.some(({ method }) => method === "POST")).toBe(false);

    type("For how long, in hours", "2", asked);
    press("Make it", asked);
    expect(
      await asked.findByText(/web works in a database or a folder that is not in the project/),
    ).toBeTruthy();

    answer = withStatus(202, sandbox(4, { state: "making" }));
    press("Make it", asked);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.calls.filter(({ method }) => method === "POST").at(-1)?.body).toEqual({
      model: "shop",
      hours: 2,
    });
  });

  it("has no structural accessibility problem", async () => {
    installFakeServer(pages(list({ models: [model("shop")], sandboxes: [sandbox(1)] })));
    renderApp(PAGE);
    await screen.findByText("shop-sandbox-1");
    const { violations } = await axe.run(document.body, { rules: { "color-contrast": { enabled: false } } });
    const wcag = violations.filter(({ tags }) => tags.some((tag) => tag.startsWith("wcag")));
    expect(wcag.flatMap(({ id, nodes }) => nodes.map(({ html }) => `${id}: ${html.slice(0, 160)}`))).toEqual(
      [],
    );
  });
});

describe("the key of a program that works in sandboxes", () => {
  const key = {
    id: "k1",
    name: "helper",
    prefix: "ops_abc",
    level: "read",
    projects: [],
    sandboxModels: ["shop"],
    lastUsedAt: null,
    expiresAt: "2999-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const KEYS = "/settings/user/api-keys";
  const newKey = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "New key" }));
    return dialog();
  };

  it("names the projects it may have copied, and nothing else", async () => {
    const server = installFakeServer(
      pages(list({ models: [model("shop")] }), {
        "GET /me/api-keys": { keys: [key] },
        "POST /me/api-keys": { ...key, token: "ops_abc_secret" },
      }),
    );
    renderApp(KEYS);
    const row = within((await screen.findByText("helper")).closest("tr") as HTMLElement);
    expect(row.getByText("Sandboxes")).toBeTruthy();
    expect(row.getByText("shop")).toBeTruthy();

    const asked = await newKey();
    fireEvent.change(asked.getByLabelText("Name"), { target: { value: "helper" } });
    // Ticked for a key that reads, it says nothing of what one of sandboxes may copy.
    fireEvent.click(await asked.findByRole("checkbox", { name: "blog" }));
    press("Sandboxes", asked);
    await waitFor(() => expect(asked.queryByRole("checkbox", { name: "blog" })).toBeNull());
    await asked.findByRole("checkbox", { name: "shop" });
    press("Create key", asked);
    expect(await asked.findByText("Pick at least one project.")).toBeTruthy();
    expect(server.calls.some(({ method }) => method === "POST")).toBe(false);

    fireEvent.click(asked.getByRole("checkbox", { name: "shop" }));
    press("Create key", asked);
    await waitFor(() =>
      expect(server.calls.find(({ method }) => method === "POST")?.body).toEqual({
        name: "helper",
        expiresInDays: 90,
        sandboxModels: ["shop"],
      }),
    );
  });

  it("says where to choose a project when there is none to copy", async () => {
    installFakeServer(pages(list(), { "GET /me/api-keys": { keys: [] } }));
    renderApp(KEYS);
    const asked = await newKey();
    press("Sandboxes", asked);
    expect(await asked.findByText(/Choose one in Settings, Sandboxes/)).toBeTruthy();
  });

  it("is for administrators only", async () => {
    installFakeServer(
      pages(list(), {
        "GET /auth/session": { ...SIGNED_IN, user: { ...SIGNED_IN.user, role: "member" } },
        "GET /me/api-keys": { keys: [] },
      }),
    );
    renderApp(KEYS);
    const asked = await newKey();
    expect(asked.getByRole("button", { name: "Delivery pipeline" })).toBeTruthy();
    expect(asked.queryByRole("button", { name: "Sandboxes" })).toBeNull();
  });
});

describe("a closed network", () => {
  const CLOSED = "Closed network";
  const isOn = (asked: Awaited<ReturnType<typeof dialog>>) =>
    asked.getByRole("switch", { name: CLOSED }).getAttribute("aria-checked") === "true";

  it("is chosen when the project is made", async () => {
    const server = installFakeServer(pages(list(), { "POST /projects": withStatus(201, project("lab")) }));
    renderApp("/");
    fireEvent.click(await screen.findByRole("button", { name: "New project" }));
    const asked = await dialog();
    expect(isOn(asked)).toBe(false);
    fireEvent.change(asked.getByLabelText("Project name"), { target: { value: "lab" } });
    fireEvent.click(asked.getByRole("switch", { name: CLOSED }));
    press("Create", asked);
    await waitFor(() =>
      expect(server.calls.find(({ method }) => method === "POST")?.body).toMatchObject({
        name: "lab",
        closedNetwork: true,
      }),
    );
  });

  it("is that of the original for a copy, until somebody says otherwise", async () => {
    const lab = project("lab", { closedNetwork: true });
    const server = installFakeServer(
      pages(list(), { "GET /projects/lab": lab, "POST /projects/lab/duplicate": withStatus(409, {}) }),
    );
    renderApp("/projects/lab/settings");
    fireEvent.click(await screen.findByRole("button", { name: "Duplicate this project" }));
    const asked = await dialog();
    await waitFor(() => expect(isOn(asked)).toBe(true));
    const sent = () => server.calls.filter(({ method }) => method === "POST").map(({ body }) => body);

    press("Duplicate", asked);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).not.toHaveProperty("closedNetwork");

    fireEvent.click(asked.getByRole("switch", { name: CLOSED }));
    await waitFor(() => expect(isOn(asked)).toBe(false));
    press("Duplicate", asked);
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()[1]).toMatchObject({ closedNetwork: false });
  });

  it("is said beside the project's name, and of a sandbox what it is a copy of", async () => {
    const lab = project("lab", { closedNetwork: true });
    const trial = project("shop-sandbox-1", { closedNetwork: true, sandboxOf: "shop" });
    installFakeServer({
      "GET /projects": { projects: [lab, trial, project("shop")], viewer: { admin: true, canCreate: true } },
    });
    renderApp("/");
    expect(await screen.findByText(CLOSED)).toBeTruthy();
    expect(screen.getByText("Sandbox of shop")).toBeTruthy();
    // One of the two says enough, and the third project says nothing.
    expect(screen.getAllByText(CLOSED)).toHaveLength(1);
  });

  it("leaves no private network to turn on, and says what becomes of a sandbox that is kept", async () => {
    const trial = project("shop-sandbox-1", {
      closedNetwork: true,
      sandboxOf: "shop",
      expiry: { expiresAt: inHours(3), deleteVolumes: true, warnedAt: null, removing: false, blocked: null },
    });
    installFakeServer(
      pages(list(), {
        "GET /projects/shop-sandbox-1": trial,
        // A panel of one server has no private network to speak of.
        "GET /nodes": {
          main: { label: "Lyon", place: null, closed: false, services: 1 },
          nodes: [managedNode()],
        },
      }),
    );
    renderApp("/projects/shop-sandbox-1/settings");
    expect(await screen.findByText(/The network of this project is closed/)).toBeTruthy();
    expect(screen.getByText(/it becomes a project like any other/)).toBeTruthy();
  });
});
