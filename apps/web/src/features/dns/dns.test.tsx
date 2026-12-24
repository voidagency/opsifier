// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type { DnsAccount, DnsChange, DnsName, DnsNameDetail } from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeRoute, installFakeServer, renderApp, resetApp, withStatus } from "../../testing/appHarness";
import { delayOf } from "./delay";

afterEach(resetApp);

const PANEL = "203.0.113.10";
const NODE = "203.0.113.20";
const ELSEWHERE = "198.51.100.7";
const ZONE = "Z0123456789ABCDEFGHIJ";
const SERVERS = ["ns-1.example.net", "ns-2.example.net"];

const ACCOUNT: DnsAccount = {
  id: "a1",
  name: "Route 53",
  kind: "aws-route53",
  accessKeyId: "TESTKEYTESTKEY0001",
  zoneIds: [ZONE],
  zones: [{ id: ZONE, name: "example.com", nameServers: SERVERS, inCharge: true, otherNameServers: [] }],
  lastCheckAt: "2026-01-01T00:00:00.000Z",
  lastCheckError: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const nameOf = (name: string, more: Partial<DnsName> = {}): DnsName => ({
  name,
  zone: "example.com",
  account: "a1",
  state: "elsewhere",
  leadsTo: [ELSEWHERE],
  server: null,
  follows: null,
  answered: true,
  services: [{ project: "shop", service: "web", node: null }],
  locked: null,
  seen: `seen-${name}`,
  ...more,
});

const detailOf = (name: DnsName, more: Partial<DnsNameDetail> = {}): DnsNameDetail => ({
  ...name,
  servers: [
    { node: "main", address: PANEL },
    { node: "north", address: NODE },
  ],
  keptFor: 300,
  followers: [],
  ...more,
});

const ACTION = {
  id: "act1",
  type: "dns.point",
  title: "Point shop.example.com",
  status: "succeeded",
  projectName: null,
  serviceName: null,
  actorEmail: "admin@example.com",
  origin: "session",
  hasLog: true,
  error: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  startedAt: "2026-01-01T00:00:00.000Z",
  finishedAt: "2026-01-01T00:00:05.000Z",
};

const CHANGE: DnsChange = {
  id: "c1",
  name: "shop.example.com",
  zone: "example.com",
  before: [{ type: "A", values: [ELSEWHERE], ttl: 300 }],
  after: [{ type: "A", values: [PANEL], ttl: 300 }],
  from: [ELSEWHERE],
  to: [PANEL],
  changedBy: "admin@example.com",
  changedAt: "2026-01-02T00:00:00.000Z",
  actionId: "act1",
  undone: false,
  canUndo: true,
};

const routes = (names: DnsName[] = [], more: FakeRoute = {}): FakeRoute => ({
  "GET /dns/accounts": { accounts: [ACCOUNT] },
  "GET /dns/names": { names, servers: detailOf(nameOf("x.example.com")).servers, problems: [] },
  "GET /dns/changes": { changes: [] },
  "GET /actions/act1": { ...ACTION, log: "Written.\n", logTruncated: false, logSeq: 1 },
  ...Object.fromEntries(names.map((name) => [`GET /dns/names/${name.name}`, detailOf(name)])),
  ...more,
});

const sent = (server: ReturnType<typeof installFakeServer>, method: string, path: string) =>
  server.calls.filter((call) => call.method === method && call.path === path);
const click = (element: HTMLElement) => fireEvent.click(element);
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe("the DNS accounts", () => {
  it("asks for one before anything else, and connects it", async () => {
    const server = installFakeServer({
      ...routes([], { "GET /dns/accounts": { accounts: [] } }),
      "POST /dns/accounts": () => {
        server.set({ "GET /dns/accounts": { accounts: [ACCOUNT] } });
        return ACCOUNT;
      },
    });
    renderApp("/settings/server/dns");
    expect(await screen.findByText("No DNS account")).toBeTruthy();
    expect(sent(server, "GET", "/dns/names")).toHaveLength(0);

    click(screen.getByRole("button", { name: "Connect an account" }));
    const dialog = within(await screen.findByRole("dialog"));
    type("Name", "Route 53");
    fireEvent.change(dialog.getByLabelText(/Hosted zone IDs/), {
      target: { value: `/hostedzone/${ZONE}\nZ9876543210ABCDEFGHIJ` },
    });
    type("Access key ID", "TESTKEYTESTKEY0001");
    type("Secret access key", "a test value, no key");
    click(dialog.getByRole("button", { name: "Connect an account" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent(server, "POST", "/dns/accounts")[0]?.body).toEqual({
      name: "Route 53",
      accessKeyId: "TESTKEYTESTKEY0001",
      secretAccessKey: "a test value, no key",
      zoneIds: [`/hostedzone/${ZONE}`, "Z9876543210ABCDEFGHIJ"],
    });
    expect(await screen.findByText("example.com")).toBeTruthy();
  });

  it("writes the policy for the zones typed so far", async () => {
    installFakeServer(routes([], { "GET /dns/accounts": { accounts: [] } }));
    renderApp("/settings/server/dns");
    click(await screen.findByRole("button", { name: "Connect an account" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.querySelector("pre")?.textContent).toContain("arn:aws:route53:::hostedzone/*");
    expect(dialog.querySelector("pre")?.textContent).toContain("route53:ListHostedZones");

    fireEvent.change(within(dialog).getByLabelText(/Hosted zone IDs/), { target: { value: ZONE } });
    expect(dialog.querySelector("pre")?.textContent).toContain(`arn:aws:route53:::hostedzone/${ZONE}`);
    expect(dialog.querySelector("pre")?.textContent).not.toContain("hostedzone/*");
    expect(dialog.querySelector("pre")?.textContent).not.toContain("route53:ListHostedZones");
  });

  it("keeps the secret when the box is left empty", async () => {
    const server = installFakeServer({ ...routes(), "PUT /dns/accounts/a1": ACCOUNT });
    renderApp("/settings/server/dns");
    fireEvent.keyDown(await screen.findByLabelText("Actions for Route 53"), { key: "Enter" });
    click(await screen.findByRole("menuitem", { name: "Edit" }));
    expect(await screen.findByText("Leave empty to keep the current one.")).toBeTruthy();
    click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent(server, "PUT", "/dns/accounts/a1")).toHaveLength(1));
    expect(sent(server, "PUT", "/dns/accounts/a1")[0]?.body).toMatchObject({ secretAccessKey: "" });
  });

  it("says when a domain uses other name servers, and which it should", async () => {
    const zone = { ...ACCOUNT.zones[0], inCharge: false, otherNameServers: ["dns1.old.example"] };
    installFakeServer(routes([], { "GET /dns/accounts": { accounts: [{ ...ACCOUNT, zones: [zone] }] } }));
    renderApp("/settings/server/dns");
    expect(await screen.findByText("The domain doesn't use these records")).toBeTruthy();
    expect(screen.getByText(/It uses dns1\.old\.example\./)).toBeTruthy();
    expect(screen.getByText(/has to name ns-1\.example\.net, ns-2\.example\.net\./)).toBeTruthy();
  });

  it("says why an account could not be read when it is checked", async () => {
    const failed = { ...ACCOUNT, lastCheckError: "The security token is invalid" };
    const server = installFakeServer({ ...routes(), "POST /dns/accounts/a1/check": failed });
    renderApp("/settings/server/dns");
    fireEvent.keyDown(await screen.findByLabelText("Actions for Route 53"), { key: "Enter" });
    click(await screen.findByRole("menuitem", { name: "Check now" }));
    expect(await screen.findByText("Route 53 could not be read")).toBeTruthy();
    expect(screen.getByText("The security token is invalid")).toBeTruthy();
    expect(sent(server, "POST", "/dns/accounts/a1/check")).toHaveLength(1);
  });

  it("removes one after saying what that changes", async () => {
    const server = installFakeServer({ ...routes(), "DELETE /dns/accounts/a1": {} });
    renderApp("/settings/server/dns");
    fireEvent.keyDown(await screen.findByLabelText("Actions for Route 53"), { key: "Enter" });
    click(await screen.findByRole("menuitem", { name: "Remove" }));
    expect(await screen.findByText(/your names keep leading where they do/)).toBeTruthy();
    click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(sent(server, "DELETE", "/dns/accounts/a1")).toHaveLength(1));
  });
});

describe("the names", () => {
  it("lists first those that don't lead here", async () => {
    installFakeServer(
      routes([
        nameOf("a.example.com", { state: "here", leadsTo: [PANEL], server: "main" }),
        nameOf("b.example.com", { state: "nowhere", leadsTo: [] }),
        nameOf("c.example.com", { follows: "*.example.com" }),
      ]),
    );
    renderApp("/settings/server/dns");
    const list = await screen.findByRole("region", { name: "Names" });
    await within(list).findByText("a.example.com");
    const shown = within(list).getAllByRole("listitem");
    expect(shown.map((row) => row.querySelector("p span")?.textContent)).toEqual([
      "c.example.com",
      "b.example.com",
      "a.example.com",
    ]);
    expect(within(list).getAllByText("shop/web")).toHaveLength(3);
    expect(shown[0]?.textContent).toContain(`${ELSEWHERE} (like *.example.com)`);
    expect(shown[1]?.textContent).toContain("nowhere");
    expect(within(list).getByRole("img", { name: "Leads here" })).toBeTruthy();
  });

  it("shows what a change does, then makes it with what was seen, and opens its log", async () => {
    const server = installFakeServer({
      ...routes([nameOf("shop.example.com")]),
      "POST /dns/names/shop.example.com/point": { ...ACTION },
    });
    renderApp("/settings/server/dns");
    click(await screen.findByRole("button", { name: "Point here: shop.example.com" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Point shop.example.com" }));
    expect(await dialog.findByText("Leads now to")).toBeTruthy();
    expect(dialog.getByText(ELSEWHERE)).toBeTruthy();
    expect(dialog.getByText(PANEL)).toBeTruthy();
    expect(dialog.getByText(/can keep going where it led for 5 minutes/)).toBeTruthy();
    click(dialog.getByRole("button", { name: "Point it" }));

    await waitFor(() => expect(sent(server, "POST", "/dns/names/shop.example.com/point")).toHaveLength(1));
    expect(sent(server, "POST", "/dns/names/shop.example.com/point")[0]?.body).toEqual({
      to: { node: "main" },
      seen: "seen-shop.example.com",
    });
    const log = within(await screen.findByRole("dialog", { name: "Name pointed to a server" }));
    expect(await log.findByText("Written.")).toBeTruthy();
  });

  it("keeps the dialog with the reason when the records are others by now", async () => {
    installFakeServer({
      ...routes([nameOf("shop.example.com")]),
      "POST /dns/names/shop.example.com/point": () =>
        withStatus(409, { error: { code: "dns_records_changed", message: "The records changed." } }),
    });
    renderApp("/settings/server/dns");
    click(await screen.findByRole("button", { name: "Point here: shop.example.com" }));
    await screen.findByText("Leads now to");
    click(screen.getByRole("button", { name: "Point it" }));
    expect(await screen.findByText(/The records changed since you looked: nothing was written/)).toBeTruthy();
  });

  it("offers no change for a name it can't change, and says why", async () => {
    installFakeServer(
      routes([
        nameOf("near.example.com", { locked: "routing_policy" }),
        nameOf("old.example.com", { locked: "not_in_charge" }),
      ]),
    );
    renderApp("/settings/server/dns");
    expect(await screen.findByText(/Route 53 picks one of several records/)).toBeTruthy();
    expect(screen.getByText(/doesn't use the records of example\.com that this account holds/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Point here/ })).toBeNull();
  });

  it("offers a node only where it answers on the name", async () => {
    const mine = nameOf("shop.example.com");
    const onNode = nameOf("blog.example.com", {
      services: [{ project: "blog", service: "web", node: "north" }],
    });
    installFakeServer(routes([mine, onNode]));
    renderApp("/settings/server/dns");
    const choices = async (name: string) => {
      click(await screen.findByRole("button", { name: `Point here: ${name}` }));
      const target = await screen.findByLabelText("Send it to");
      fireEvent.keyDown(target, { key: "ArrowDown" });
      const options = (await screen.findAllByRole("option")).map((option) => option.textContent);
      fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
      click(await screen.findByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      return options;
    };
    expect((await choices("shop.example.com")).join("|")).not.toContain(NODE);
    expect((await choices("blog.example.com")).join("|")).toContain(NODE);
  });

  it("points a wildcard typed by hand to an address outside the panel, with what follows it", async () => {
    const wildcard = nameOf("*.example.com", { services: [], answered: false });
    const server = installFakeServer({
      ...routes(),
      "GET /dns/names/*.example.com": detailOf(wildcard, {
        followers: Array.from({ length: 10 }, (_, index) => `s${index}.example.com`),
      }),
      "POST /dns/names/*.example.com/point": { ...ACTION },
    });
    renderApp("/settings/server/dns");
    click(await screen.findByRole("button", { name: "Point another name" }));
    type("Name", "not a name");
    click(screen.getByRole("button", { name: "Look it up" }));
    expect(await screen.findByText(/Enter a full name such as/)).toBeTruthy();

    type("Name", "*.Example.com");
    click(screen.getByRole("button", { name: "Look it up" }));
    expect(await screen.findByText(/s0\.example\.com, .*s7\.example\.com/)).toBeTruthy();
    expect(screen.getByText(/and 2 more/)).toBeTruthy();

    fireEvent.keyDown(screen.getByLabelText("Send it to"), { key: "ArrowDown" });
    click(await screen.findByRole("option", { name: "Another address" }));
    click(await screen.findByRole("button", { name: "Point it" }));
    expect(await screen.findByText("Enter an IP address.")).toBeTruthy();
    type("Address", " 198.51.100.9 ");
    click(screen.getByRole("button", { name: "Point it" }));
    await waitFor(() => expect(sent(server, "POST", "/dns/names/*.example.com/point")).toHaveLength(1));
    expect(sent(server, "POST", "/dns/names/*.example.com/point")[0]?.body).toEqual({
      to: { address: "198.51.100.9" },
      seen: "seen-*.example.com",
    });
  });

  it("warns that nothing answers yet, and says when a name already leads there", async () => {
    installFakeServer({
      ...routes([nameOf("done.example.com", { state: "here", leadsTo: [PANEL], server: "main" })]),
      "GET /dns/names/new.example.com": detailOf(
        nameOf("new.example.com", { answered: false, services: [], state: "nowhere", leadsTo: [] }),
      ),
    });
    renderApp("/settings/server/dns");
    click(await screen.findByRole("button", { name: "Point another name" }));
    type("Name", "new.example.com");
    click(screen.getByRole("button", { name: "Look it up" }));
    expect(await screen.findByText(/Nothing here answers on this name yet/)).toBeTruthy();
    click(screen.getByRole("button", { name: "Cancel" }));

    click(await screen.findByRole("button", { name: "Change where done.example.com leads" }));
    expect(await screen.findByText(/It already leads there/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
  });

  it("names the zones it could not read", async () => {
    installFakeServer(
      routes([], {
        "GET /dns/names": {
          names: [],
          servers: [],
          problems: [{ account: "a1", zone: "example.com", message: "Rate exceeded" }],
        },
      }),
    );
    renderApp("/settings/server/dns");
    expect(await screen.findByText("example.com could not be read")).toBeTruthy();
    expect(screen.getByText("Rate exceeded")).toBeTruthy();
  });
});

describe("the changes", () => {
  it("puts one back once that is confirmed", async () => {
    const server = installFakeServer({
      ...routes([], {
        "GET /dns/changes": {
          changes: [CHANGE, { ...CHANGE, id: "c0", name: "old.example.com", undone: true, canUndo: false }],
        },
      }),
      "POST /dns/changes/c1/undo": { ...ACTION, type: "dns.undo" },
    });
    renderApp("/settings/server/dns");
    const part = within(await screen.findByRole("region", { name: "Changes made here" }));
    expect(part.getAllByRole("listitem")).toHaveLength(2);
    expect(part.getByText(/put back since/)).toBeTruthy();
    expect(part.queryByRole("button", { name: "Put old.example.com back" })).toBeNull();

    click(part.getByRole("button", { name: "Put back shop.example.com" }));
    expect(
      await screen.findByText(
        `shop.example.com leads to ${PANEL}. It will lead to ${ELSEWHERE} again, with the records it had.`,
      ),
    ).toBeTruthy();
    click(screen.getByRole("button", { name: "Put back" }));
    await waitFor(() => expect(sent(server, "POST", "/dns/changes/c1/undo")).toHaveLength(1));
  });
});

const DOMAIN = {
  destination: "service",
  id: "d1",
  projectName: "shop",
  serviceName: "web",
  host: "shop.example.com",
  path: "/",
  stripPath: false,
  port: 80,
  https: true,
  primary: true,
  destinationProtocol: "http",
  destinationPath: "/",
  upstreamServerName: null,
  upstreamCa: null,
  certificateResolver: null,
  wildcard: false,
  middlewares: [],
  url: "https://shop.example.com/",
  internalUrl: "http://shop_web:80/",
  composeService: null,
  tls: "pending",
};

const PROJECTS = {
  projects: [
    {
      name: "shop",
      createdAt: "2026-01-01T00:00:00.000Z",
      services: [
        {
          projectName: "shop",
          name: "web",
          type: "app",
          status: "running",
          replicas: { running: 1, desired: 1 },
          activeAction: null,
          runtimeUncertain: null,
          wake: [],
          lastDeployedAt: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    },
  ],
};

const domainRoutes = (domains: unknown[]): FakeRoute => ({
  "GET /domains": { domains, serverIp: PANEL },
  "GET /projects": PROJECTS,
});

describe("next to a domain", () => {
  it("says that its name leads elsewhere, and sends it here", async () => {
    const server = installFakeServer({
      ...routes([nameOf("shop.example.com")]),
      ...domainRoutes([DOMAIN]),
      "POST /dns/names/shop.example.com/point": { ...ACTION },
    });
    renderApp("/domains");
    expect(await screen.findByText("DNS leads to")).toBeTruthy();
    expect(screen.getByText(ELSEWHERE)).toBeTruthy();
    click(screen.getByRole("button", { name: "Point here: shop.example.com" }));
    await screen.findByText("Leads now to");
    click(screen.getByRole("button", { name: "Point it" }));
    await waitFor(() => expect(sent(server, "POST", "/dns/names/shop.example.com/point")).toHaveLength(1));
  });

  it("says nothing of one that leads here", async () => {
    const server = installFakeServer({
      ...routes([nameOf("shop.example.com", { state: "here", leadsTo: [PANEL], server: "main" })]),
      ...domainRoutes([DOMAIN]),
    });
    renderApp("/domains");
    await waitFor(() => expect(sent(server, "GET", "/dns/names")).toHaveLength(1));
    expect(await screen.findByText("https://shop.example.com/")).toBeTruthy();
    expect(screen.queryByText("DNS leads to")).toBeNull();
  });

  it("looks again once a change is over, whoever made it", async () => {
    const server = installFakeServer({ ...routes([nameOf("shop.example.com")]), ...domainRoutes([DOMAIN]) });
    const app = renderApp("/domains");
    expect(await screen.findByText("DNS leads to")).toBeTruthy();
    const here = nameOf("shop.example.com", { state: "here", leadsTo: [PANEL], server: "main" });
    server.set({ "GET /dns/names": { names: [here], servers: [], problems: [] } });
    app.emit("actions", { ...ACTION, status: "running", finishedAt: null });
    expect(sent(server, "GET", "/dns/names")).toHaveLength(1);
    app.emit("actions", ACTION);
    await waitFor(() => expect(screen.queryByText("DNS leads to")).toBeNull());
    expect(sent(server, "GET", "/dns/names")).toHaveLength(2);
  });

  it("asks nothing for somebody who isn't an administrator", async () => {
    const server = installFakeServer({
      ...routes([nameOf("shop.example.com")]),
      ...domainRoutes([DOMAIN]),
      "GET /auth/session": {
        status: "signed-in",
        user: {
          id: "u2",
          email: "dev@example.com",
          role: "member",
          twoFactorEnabled: false,
          hostAdmin: false,
        },
      },
    });
    renderApp("/domains");
    expect(await screen.findByText("https://shop.example.com/")).toBeTruthy();
    expect(sent(server, "GET", "/dns/names")).toHaveLength(0);
    expect(screen.queryByText("DNS leads to")).toBeNull();
  });
});

describe("while a domain is being added", () => {
  const openForm = async (name: DnsNameDetail, more: FakeRoute = {}) => {
    const server = installFakeServer({
      ...routes(),
      ...domainRoutes([]),
      [`GET /dns/names/${name.name}`]: name,
      "GET /projects/shop/services/web/exposed-ports": { ports: [] },
      "POST /projects/shop/services/web/domains": { ...DOMAIN, host: name.name },
      [`POST /dns/names/${name.name}/point`]: { ...ACTION },
      ...more,
    });
    renderApp("/domains");
    click((await screen.findAllByRole("button", { name: "Add domain" }))[0] as HTMLElement);
    fireEvent.change(await screen.findByLabelText("Host"), { target: { value: name.name } });
    fireEvent.keyDown(screen.getByLabelText("Project"), { key: "ArrowDown" });
    click(await screen.findByRole("option", { name: "shop" }));
    fireEvent.keyDown(screen.getByLabelText("Service"), { key: "ArrowDown" });
    click(await screen.findByRole("option", { name: "web" }));
    return server;
  };
  const unanswered = { answered: false, services: [] };

  it("sends along a name that leads nowhere yet", async () => {
    const server = await openForm(
      detailOf(nameOf("new.example.com", { ...unanswered, state: "nowhere", leadsTo: [] })),
    );
    const box = await screen.findByRole("switch", { name: "Point this name here" });
    expect(box.getAttribute("aria-checked")).toBe("true");
    click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(sent(server, "POST", "/dns/names/new.example.com/point")).toHaveLength(1));
    expect(sent(server, "POST", "/projects/shop/services/web/domains")).toHaveLength(1);
    // Its log opens: what was asked for may take minutes, and can fail.
    expect(await screen.findByRole("dialog", { name: "Name pointed to a server" })).toBeTruthy();
  });

  it("leaves one that leads elsewhere where it is, unless that is asked for", async () => {
    const server = await openForm(detailOf(nameOf("shop.example.com", unanswered)));
    const box = await screen.findByRole("switch", { name: "Point this name here" });
    expect(box.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText(new RegExp(`It leads to ${ELSEWHERE}`))).toBeTruthy();
    click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent(server, "POST", "/projects/shop/services/web/domains")).toHaveLength(1);
    expect(sent(server, "POST", "/dns/names/shop.example.com/point")).toHaveLength(0);
  });

  it("keeps the domain and says so when its name could not be sent here", async () => {
    await openForm(detailOf(nameOf("shop.example.com", unanswered)), {
      "POST /dns/names/shop.example.com/point": () =>
        withStatus(503, { error: { code: "dns_unreachable", message: "No answer." } }),
    });
    click(await screen.findByRole("switch", { name: "Point this name here" }));
    click(screen.getByRole("button", { name: "Add" }));
    expect(
      await screen.findByText("The domain is there, but shop.example.com still leads elsewhere"),
    ).toBeTruthy();
    expect(screen.getByText("The DNS provider didn't answer. Try again in a moment.")).toBeTruthy();
  });

  it("offers nothing for a name that already leads here, or whose records nobody gave it", async () => {
    const server = await openForm(
      detailOf(nameOf("shop.example.com", { ...unanswered, leadsTo: [PANEL], server: "main" })),
    );
    await waitFor(() => expect(sent(server, "GET", "/dns/names/shop.example.com")).toHaveLength(1));
    fireEvent.change(screen.getByLabelText("Host"), { target: { value: "shop.elsewhere.example" } });
    await waitFor(() => expect(sent(server, "GET", "/dns/names/shop.elsewhere.example")).toHaveLength(1));
    expect(screen.queryByRole("switch", { name: "Point this name here" })).toBeNull();
  });
});

describe("how long an answer is kept", () => {
  it.each([
    [45, "en", "45 seconds"],
    [60, "en", "1 minute"],
    [300, "fr", "5 minutes"],
    [3500, "en", "59 minutes"],
    [7200, "fr", "2 heures"],
  ])("says %i seconds in words", (seconds, language, words) => {
    expect(delayOf(seconds, language).replace(/\s/g, " ")).toBe(words);
  });
});
