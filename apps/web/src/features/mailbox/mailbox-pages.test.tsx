// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type {
  ActionEntry,
  FoundMailHost,
  HeldMessage,
  HeldMessageDetail,
  MailboxState,
  ServiceDetail,
} from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type FakeRoute, installFakeServer, renderApp, resetApp, withStatus } from "../../testing/appHarness";
import { managedNode, serviceOn, splitProject } from "../../testing/nodes";

afterEach(resetApp);

const SERVICE = "/projects/shop/services/mail";
const MAILBOX = `${SERVICE}/mailbox`;
const PAGE = "/projects/shop/mailbox/mail";
const LONG_AGO = "2026-01-01T00:00:00.000Z";
const FIRST = "1767000000000-0000000a";
const SECOND = "1767000060000-0000000b";

const detail = (overrides: Partial<ServiceDetail> = {}): ServiceDetail => ({
  projectName: "shop",
  name: "mail",
  type: "mailbox",
  status: "running",
  replicas: { running: 1, desired: 1 },
  activeAction: null,
  runtimeUncertain: null,
  wake: ["succeeded"],
  lastDeployedAt: LONG_AGO,
  createdAt: LONG_AGO,
  source: null,
  notes: "",
  notesHidden: false,
  stopped: false,
  primaryUrl: null,
  pendingChanges: false,
  answering: null,
  ...overrides,
});

const state = (overrides: Partial<MailboxState> = {}): MailboxState => ({
  address: "mail",
  ports: [25, 587, 2525, 1025],
  hosts: ["smtp.example.com"],
  inForce: ["smtp.example.com"],
  toRestart: [],
  found: [{ host: "smtp.example.com", service: "web", variable: "SMTP_HOST", held: true, reason: null }],
  total: 2,
  ...overrides,
});

const message = (overrides: Partial<HeldMessage> = {}): HeldMessage => ({
  id: FIRST,
  receivedAt: LONG_AGO,
  from: { name: "The shop", address: "shop@example.com" },
  to: [{ name: "", address: "orders@example.com" }],
  subject: "New order",
  sizeBytes: 2048,
  ...overrides,
});

const opened: HeldMessageDetail = {
  ...message(),
  cc: [],
  replyTo: [],
  recipients: ["orders@example.com", "boss@example.com"],
  sender: "bounce@example.com",
  port: 587,
  text: "See the order",
  html: '<script>parent.hacked = true</script><p>See <a href="https://example.com/orders/1">it</a></p>',
  cut: false,
  links: ["https://example.com/orders/1"],
  attachments: [{ index: 0, name: "order.pdf", type: "application/pdf", sizeBytes: 1024 }],
  headers: [{ name: "Subject", value: "New order" }],
};

const action: ActionEntry = {
  id: "a1",
  type: "service.deploy",
  title: "Deploy shop/mail",
  status: "succeeded",
  phase: null,
  projectName: "shop",
  serviceName: "mail",
  createdAt: LONG_AGO,
  startedAt: LONG_AGO,
  finishedAt: LONG_AGO,
  error: null,
  hasLog: false,
  actorEmail: null,
  origin: "session",
  originDetail: null,
};

const routes = (overrides: Record<string, FakeRoute> = {}): Record<string, FakeRoute> => ({
  "GET /projects": { projects: [{ name: "shop", createdAt: LONG_AGO, expiry: null, services: [] }] },
  "GET /projects/shop": { name: "shop", createdAt: LONG_AGO, expiry: null, services: [] },
  [`GET ${SERVICE}`]: detail(),
  [`GET ${MAILBOX}`]: state(),
  [`GET ${MAILBOX}/messages`]: {
    messages: [message({ id: SECOND, subject: "" }), message()],
    matching: 2,
    total: 2,
  },
  [`GET ${MAILBOX}/messages/${FIRST}`]: opened,
  ...overrides,
});

describe("the mail of a project", () => {
  it("is listed, and each message opens with whom it was for and where its links lead", async () => {
    installFakeServer(routes());
    const app = renderApp(PAGE);

    expect(await screen.findByText("2 messages")).toBeTruthy();
    expect(screen.getByRole("link", { name: "(no subject)" })).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "New order" }));

    expect(await screen.findByRole("heading", { name: "New order" })).toBeTruthy();
    expect(app.router.state.location.search).toEqual({ message: FIRST });
    expect(screen.getByText("The shop <shop@example.com>")).toBeTruthy();
    // Named nowhere in the message: only the mail server was told.
    expect(screen.getByText("Blind copy").nextElementSibling?.textContent).toBe("boss@example.com");
    const link = screen.getByRole("link", { name: "https://example.com/orders/1" });
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(screen.getByRole("link", { name: "order.pdf" }).getAttribute("href")).toContain(
      `${MAILBOX}/messages/${FIRST}/attachments/0`,
    );

    fireEvent.click(screen.getByRole("link", { name: "All messages" }));
    await waitFor(() => expect(app.router.state.location.search).toEqual({}));
  });

  it("shows the page of a message where nothing of it can run, nor be fetched", async () => {
    installFakeServer(routes());
    renderApp(`${PAGE}?message=${FIRST}`);

    const frame = await screen.findByTitle<HTMLIFrameElement>(/Page of the message/);
    expect(frame.getAttribute("sandbox")).not.toMatch(/allow-(?:scripts|same-origin|forms|top)/);
    const written = frame.getAttribute("srcdoc") ?? "";
    expect(written.indexOf("default-src 'none'")).toBeGreaterThan(-1);
    expect(written.indexOf("default-src 'none'")).toBeLessThan(written.indexOf("<script>"));

    fireEvent.click(screen.getByRole("button", { name: "Text" }));
    expect(screen.getByText("See the order")).toBeTruthy();
    expect(screen.queryByTitle(/Page of the message/)).toBeNull();
  });

  it("is looked for by who it is for or what it is about", async () => {
    installFakeServer(routes());
    const app = renderApp(PAGE);
    fireEvent.change(await screen.findByLabelText("Look for somebody or a subject"), {
      target: { value: "orders@" },
    });
    await waitFor(() => expect(app.router.state.location.search).toEqual({ search: "orders@" }));
    await waitFor(() =>
      expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("search=orders%40"))).toBe(
        true,
      ),
    );
  });

  it("goes for good once that is confirmed", async () => {
    const server = installFakeServer(routes({ [`DELETE ${MAILBOX}/messages`]: { removed: 2 } }));
    renderApp(PAGE);
    fireEvent.click(await screen.findByRole("button", { name: "Empty" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/2 messages it holds are deleted/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Empty it" }));
    await waitFor(() => expect(server.calls.some(({ method }) => method === "DELETE")).toBe(true));
  });

  it("is not for who may only look at the project", async () => {
    installFakeServer(
      routes({
        [`GET ${MAILBOX}`]: withStatus(403, { error: { code: "forbidden", message: "Operators only" } }),
        [`GET ${MAILBOX}/messages`]: withStatus(403, {
          error: { code: "forbidden", message: "Operators only" },
        }),
      }),
    );
    renderApp(PAGE);
    expect(await screen.findByText("The mail is for operators")).toBeTruthy();
  });
});

describe("what still leaves", () => {
  const leaving: FoundMailHost = {
    host: "relay.example.com",
    service: "blog",
    variable: "MAILER_DSN",
    held: false,
    reason: "not_answered",
  };

  it("is said above the messages, and is held once its server is added", async () => {
    const server = installFakeServer(
      routes({
        [`GET ${MAILBOX}`]: state({ found: [leaving] }),
        [`PUT ${MAILBOX}`]: state({ hosts: ["smtp.example.com", "relay.example.com"] }),
        [`POST ${SERVICE}/deploy`]: action,
        "GET /actions/a1": action,
      }),
    );
    renderApp(PAGE);
    expect(await screen.findByText("blog sends to relay.example.com (MAILER_DSN).")).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "Hold it too" }));

    fireEvent.click(await screen.findByRole("button", { name: "Add relay.example.com" }));
    fireEvent.click(screen.getByRole("button", { name: "Save and redeploy" }));
    await waitFor(() => expect(server.calls.some(({ method }) => method === "POST")).toBe(true));
    expect(server.calls.find(({ method }) => method === "PUT")?.body).toEqual({
      hosts: ["smtp.example.com", "relay.example.com"],
    });
  });

  it("is said of a server given by its address, with nothing to add to the mailbox", async () => {
    const byAddress: FoundMailHost = { ...leaving, host: "203.0.113.7", reason: "address" };
    installFakeServer(routes({ [`GET ${MAILBOX}`]: state({ found: [byAddress] }) }));
    renderApp(PAGE);
    const line = /blog sends to 203\.0\.113\.7 \(MAILER_DSN\), by its address/;
    expect(await screen.findByText(line)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Hold it too" })).toBeNull();

    fireEvent.click(screen.getByRole("link", { name: "Mail servers" }));
    expect(await screen.findByText("It answers for")).toBeTruthy();
    expect(screen.getAllByText(line)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Add 203.0.113.7" })).toBeNull();
  });

  it("is what runs since before, and one button restarts all of it", async () => {
    const late: FoundMailHost = { ...leaving, host: "smtp.example.com", reason: "started_before" };
    const before = state({
      found: [late],
      toRestart: [
        { service: "blog", hosts: ["smtp.example.com", "by-hand.example.com"] },
        { service: "web", hosts: ["by-hand.example.com"] },
      ],
    });
    const server = installFakeServer(
      routes({
        [`GET ${MAILBOX}`]: before,
        "POST /projects/shop/services/blog/restart": { ...action, id: "a2", serviceName: "blog" },
        "POST /projects/shop/services/web/restart": withStatus(409, {
          error: { code: "service_stopped", message: "Start this service first." },
        }),
      }),
    );
    renderApp(PAGE);
    expect(await screen.findByText("2 services may still send for real")).toBeTruthy();
    expect(screen.getByText("blog: smtp.example.com, by-hand.example.com")).toBeTruthy();
    expect(screen.queryByText(/still leaves/)).toBeNull();
    expect(server.calls.some(({ method }) => method === "POST")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Restart them" }));
    await waitFor(() =>
      expect(server.calls.filter(({ method }) => method === "POST").map(({ path }) => path)).toEqual([
        "/projects/shop/services/blog/restart",
        "/projects/shop/services/web/restart",
      ]),
    );
    expect(await screen.findByText("web was not restarted")).toBeTruthy();
  });

  it("is what it is told to answer for, until it is deployed with it", async () => {
    installFakeServer(
      routes({
        [`GET ${MAILBOX}`]: state({
          hosts: ["smtp.example.com", "relay.example.com", "by-hand.example.com"],
          found: [{ ...leaving, reason: "not_in_force" }],
        }),
      }),
    );
    renderApp(PAGE);
    expect(
      await screen.findByText(
        "blog sends to relay.example.com (MAILER_DSN), which is held once this mailbox is deployed.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText("What is sent to by-hand.example.com is held once this mailbox is deployed."),
    ).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Hold it too" })).toBeNull();
  });

  it("is everything while the mailbox is stopped, which is asked about first", async () => {
    const server = installFakeServer(routes({ [`POST ${SERVICE}/stop`]: action, "GET /actions/a1": action }));
    renderApp(PAGE);
    fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/it reaches people/)).toBeTruthy();
    expect(server.calls.some(({ method }) => method === "POST")).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(server.calls.some(({ method }) => method === "POST")).toBe(true));
  });

  it("is said of a mailbox that is stopped", async () => {
    installFakeServer(
      routes({
        [`GET ${SERVICE}`]: detail({
          status: "stopped",
          stopped: true,
          replicas: { running: 0, desired: 0 },
        }),
      }),
    );
    renderApp(PAGE);
    expect(await screen.findByText("Mail reaches people")).toBeTruthy();
  });

  it("is said of one that never started, which the toolbar then deploys", async () => {
    const server = installFakeServer(
      routes({
        [`GET ${SERVICE}`]: detail({
          status: "undeployed",
          replicas: { running: 0, desired: 0 },
          wake: ["failed"],
          lastDeployedAt: null,
        }),
        [`GET ${MAILBOX}/messages`]: { messages: [], matching: 0, total: 0 },
        [`POST ${SERVICE}/deploy`]: action,
        "GET /actions/a1": action,
      }),
    );
    renderApp(PAGE);
    expect(await screen.findByText("Mail reaches people")).toBeTruthy();
    // Nobody is told to have the site write to somebody meanwhile.
    expect(screen.queryByText("Nothing came yet")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() =>
      expect(server.calls.some(({ path, method }) => method === "POST" && path.endsWith("/deploy"))).toBe(
        true,
      ),
    );
  });

  it("takes no name that is none", async () => {
    installFakeServer(routes());
    renderApp(`${PAGE}/servers`);
    const field = await screen.findByLabelText("Another mail server");
    fireEvent.change(field, { target: { value: "https://smtp" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(await screen.findByText(/Enter the name of a mail server/)).toBeTruthy();
    fireEvent.change(field, { target: { value: "SMTP.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(await screen.findByText("It is in the list already")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save and redeploy" })).toBeNull();
  });
});

describe("making a mailbox", () => {
  it("starts from the server that runs the project, and says so to the panel", async () => {
    const server = installFakeServer(
      routes({
        ...splitProject([serviceOn(null, "db", { type: "postgres" }), serviceOn("edge", "front")]),
        "GET /nodes": { nodes: [managedNode()] },
        "POST /projects/shop/mailboxes": withStatus(201, detail({ node: "edge" })),
      }),
    );
    renderApp("/projects/shop/create");
    fireEvent.click(await screen.findByRole("button", { name: /Mailbox/ }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(within(dialog).getByLabelText("Node").textContent).toContain("edge"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Hold its mail" }));
    await waitFor(() =>
      expect(server.calls.find(({ method }) => method === "POST")?.body).toEqual({
        name: "mail",
        node: "edge",
      }),
    );
  });

  it("starts from the page that lists what a project can have", async () => {
    const server = installFakeServer(routes({ "POST /projects/shop/mailboxes": withStatus(201, detail()) }));
    const app = renderApp("/projects/shop/create");
    fireEvent.click(await screen.findByRole("button", { name: /Mailbox/ }));
    const dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByLabelText("Service name") as HTMLInputElement).value).toBe("mail");
    fireEvent.click(within(dialog).getByRole("button", { name: "Hold its mail" }));
    await waitFor(() => expect(app.location()).toBe(PAGE));
    expect(server.calls.find(({ method }) => method === "POST")?.body).toEqual({
      name: "mail",
      node: "main",
    });
  });
});
