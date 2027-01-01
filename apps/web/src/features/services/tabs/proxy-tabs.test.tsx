// @vitest-environment jsdom
import "../../../testing/browser-stubs";
import type { DomainEntry, ServiceDetail } from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeRoute,
  installFakeServer,
  renderApp,
  resetApp,
  withStatus,
} from "../../../testing/appHarness";

afterEach(resetApp);

const detail = (overrides: Partial<ServiceDetail> = {}): ServiceDetail => ({
  projectName: "shop",
  name: "web",
  type: "app",
  status: "running",
  replicas: { running: 1, desired: 1 },
  activeAction: null,
  runtimeUncertain: null,
  wake: ["succeeded"],
  lastDeployedAt: "2026-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
  source: { type: "image", image: "traefik/whoami:v1.10", username: null, hasPassword: false },
  notes: "",
  notesHidden: false,
  stopped: false,
  primaryUrl: "https://shop-web.example.test/",
  pendingChanges: false,
  answering: null,
  ...overrides,
});

const metrics = {
  cpuPercent: 0,
  memoryUsedBytes: 0,
  networkRxBytes: 0,
  networkTxBytes: 0,
  readAt: null,
};

const base = (extra: FakeRoute = {}): FakeRoute => ({
  "GET /projects": { projects: [{ name: "shop", createdAt: "2026-01-01T00:00:00.000Z", services: [] }] },
  "GET /projects/shop/services/web": detail(),
  "GET /projects/shop/services/web/metrics": metrics,
  ...extra,
});

const domain = (overrides: Partial<DomainEntry> = {}): DomainEntry => ({
  id: "d1",
  host: "shop-web.example.test",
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
  composeService: null,
  redirectTo: null,
  url: "https://shop-web.example.test/",
  internalUrl: "http://shop_web:80/",
  ...overrides,
});

const DOMAINS = "GET /projects/shop/services/web/domains";
const PORTS = "GET /projects/shop/services/web/domains/exposed-ports";

function dialog(): HTMLElement {
  return screen.getByRole("dialog");
}

describe("the domains tab", () => {
  it("offers to add a domain when there are none", async () => {
    installFakeServer(base({ [DOMAINS]: { domains: [] } }));
    renderApp("/projects/shop/app/web/domains");

    expect(await screen.findByText("No domains yet")).toBeTruthy();
    expect(document.querySelector('[data-illustration="no-domains"]')).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add domain" })).toBeTruthy();
  });

  it("explains a failure to load, and offers a retry", async () => {
    installFakeServer(
      base({ [DOMAINS]: withStatus(500, { error: { code: "internal_error", message: "x" } }) }),
    );
    renderApp("/projects/shop/app/web/domains");

    expect(await screen.findByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("marks the primary domain, shows HTTP-only domains, and offers Make main on the others", async () => {
    installFakeServer(
      base({
        [DOMAINS]: {
          domains: [
            domain(),
            domain({
              id: "d2",
              host: "other.example.test",
              https: false,
              primary: false,
              url: "http://other.example.test/",
            }),
          ],
        },
      }),
    );
    renderApp("/projects/shop/app/web/domains");

    expect(await screen.findByRole("img", { name: "The service's main domain" })).toBeTruthy();
    expect(screen.getByText("HTTP only")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Make this the main domain" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Edit this domain" })).toHaveLength(2);
  });

  it("says what the internal address is for, and that it skips the proxy", async () => {
    installFakeServer(base({ [DOMAINS]: { domains: [domain()] } }));
    renderApp("/projects/shop/app/web/domains");

    expect(await screen.findByText("http://shop_web:80/")).toBeTruthy();
    expect(screen.getByText(/how the project's other services reach this one/)).toBeTruthy();
    expect(screen.getByText(/no basic auth/)).toBeTruthy();
  });

  it("leads each domain with its certificate state, from what the proxy holds", async () => {
    installFakeServer(
      base({
        [DOMAINS]: { domains: [domain()] },
        "GET /domains": {
          domains: [
            { ...domain(), destination: "service", projectName: "shop", serviceName: "web", tls: "expiring" },
          ],
          serverIp: null,
        },
      }),
    );
    renderApp("/projects/shop/app/web/domains");

    expect(await screen.findByRole("img", { name: "Certificate expiring soon" })).toBeTruthy();
  });

  it("says it does not know, rather than what a domain asked for, when the certificates can't be read", async () => {
    installFakeServer(
      base({
        [DOMAINS]: {
          domains: [
            domain(),
            domain({ id: "d2", https: false, primary: false, url: "http://other.example.test/" }),
          ],
        },
      }),
    );
    renderApp("/projects/shop/app/web/domains");

    const lamp = await screen.findByRole("img", { name: "Certificate state unknown" });
    // What the words deny, a green lamp would still claim.
    expect(lamp.closest("[data-state]")?.getAttribute("data-state")).toBe("unknown");
    expect(screen.getByRole("img", { name: "HTTP only" })).toBeTruthy();
  });

  it.each([
    ["unreadable", "Certificate unreadable", "failed"],
    ["unverified", "Wildcard HTTPS not verified", "unknown"],
  ])("shows the %s state the server reports", async (tls, label, state) => {
    installFakeServer(
      base({
        [DOMAINS]: { domains: [domain()] },
        "GET /domains": {
          domains: [{ ...domain(), destination: "service", projectName: "shop", serviceName: "web", tls }],
          serverIp: null,
        },
      }),
    );
    renderApp("/projects/shop/app/web/domains");

    const lamp = await screen.findByRole("img", { name: label });
    expect(lamp.closest("[data-state]")?.getAttribute("data-state")).toBe(state);
  });

  it("states what DNS, the ports and the certificate need, from the address being typed", async () => {
    installFakeServer(
      base({
        [DOMAINS]: { domains: [] },
        [PORTS]: { ports: [] },
        "GET /domains": { domains: [], serverIp: "203.0.113.10" },
      }),
    );
    renderApp("/projects/shop/app/web/domains");

    fireEvent.click(await screen.findByRole("button", { name: "Add domain" }));
    fireEvent.change(await screen.findByLabelText("Hostname"), { target: { value: "app.example.test" } });

    expect(await screen.findByText("A record: app.example.test → 203.0.113.10")).toBeTruthy();
    expect(screen.getByText("80 and 443 open to the internet")).toBeTruthy();
    expect(
      screen.getByText("Issued automatically once DNS and port 80 are right, unless you imported one."),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("switch", { name: /HTTPS/ }));
    expect(screen.getByText("80 open to the internet")).toBeTruthy();
    expect(
      screen.queryByText("Issued automatically once DNS and port 80 are right, unless you imported one."),
    ).toBeNull();
  });

  it("says what the DNS record needs even when the server's address is unknown", async () => {
    installFakeServer(base({ [DOMAINS]: { domains: [] }, [PORTS]: { ports: [] } }));
    renderApp("/projects/shop/app/web/domains");

    fireEvent.click(await screen.findByRole("button", { name: "Add domain" }));
    fireEvent.change(await screen.findByLabelText("Hostname"), { target: { value: "app.example.test" } });

    expect(
      await screen.findByText("A record for app.example.test, pointing at this server's address"),
    ).toBeTruthy();
  });

  it("does not present HTTPS on a wildcard as working", async () => {
    installFakeServer(base({ [DOMAINS]: { domains: [] }, [PORTS]: { ports: [] } }));
    renderApp("/projects/shop/app/web/domains");

    fireEvent.click(await screen.findByRole("button", { name: "Add domain" }));
    await screen.findByLabelText("Hostname");
    fireEvent.mouseDown(screen.getByRole("tab", { name: "SSL" }), { button: 0 });
    fireEvent.click(await screen.findByRole("switch", { name: /Wildcard/ }));

    expect(await screen.findByText(/HTTPS on a wildcard is not verified yet/)).toBeTruthy();
  });

  it("strips the path and asks what to trust, only for an upstream that speaks HTTPS", async () => {
    const server = installFakeServer(
      base({
        [DOMAINS]: { domains: [] },
        [PORTS]: { ports: [] },
        "POST /projects/shop/services/web/domains": domain(),
      }),
    );
    renderApp("/projects/shop/app/web/domains");

    fireEvent.click(await screen.findByRole("button", { name: "Add domain" }));
    fireEvent.change(await screen.findByLabelText("Hostname"), { target: { value: "app.example.test" } });
    fireEvent.change(screen.getByLabelText("Path"), { target: { value: "/api" } });
    fireEvent.click(screen.getByRole("switch", { name: /Remove the path/ }));
    expect(screen.queryByLabelText(/Certificate name/)).toBeNull();

    fireEvent.click(screen.getByRole("combobox", { name: "Protocol" }));
    fireEvent.click(await screen.findByRole("option", { name: "HTTPS" }));
    fireEvent.change(await screen.findByLabelText(/Certificate name/), {
      target: { value: "backend.internal" },
    });
    fireEvent.click(within(dialog()).getByRole("button", { name: "Add" }));

    expect(await screen.findByText("Domain added")).toBeTruthy();
    expect(server.calls.find((entry) => entry.method === "POST")?.body).toMatchObject({
      path: "/api",
      stripPath: true,
      destinationProtocol: "https",
      upstreamServerName: "backend.internal",
      upstreamCa: null,
    });
  });

  it("creates a domain with the form's defaults", async () => {
    const server = installFakeServer(
      base({
        [DOMAINS]: { domains: [] },
        [PORTS]: { ports: [] },
        "POST /projects/shop/services/web/domains": domain(),
      }),
    );
    renderApp("/projects/shop/app/web/domains");

    fireEvent.click(await screen.findByRole("button", { name: "Add domain" }));
    expect(((await screen.findByLabelText("Hostname")) as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("Path") as HTMLInputElement).value).toBe("/");
    expect((screen.getByLabelText("Port") as HTMLInputElement).value).toBe("80");
    expect(screen.getByRole("switch", { name: /HTTPS/ }).getAttribute("aria-checked")).toBe("true");

    fireEvent.change(screen.getByLabelText("Hostname"), { target: { value: "app.example.test" } });
    fireEvent.click(within(dialog()).getByRole("button", { name: "Add" }));

    expect(await screen.findByText("Domain added")).toBeTruthy();
    const call = server.calls.find((entry) => entry.method === "POST");
    expect(call?.body).toEqual({
      https: true,
      host: "app.example.test",
      path: "/",
      stripPath: false,
      destinationProtocol: "http",
      port: 80,
      destinationPath: "/",
      upstreamServerName: null,
      upstreamCa: null,
      certificateResolver: null,
      wildcard: false,
      middlewares: [],
      redirectTo: null,
    });
  });

  it("sends visitors on to another hostname, and then asks for nothing of the service", async () => {
    const server = installFakeServer(
      base({
        [DOMAINS]: { domains: [] },
        [PORTS]: { ports: [] },
        "POST /projects/shop/services/web/domains": domain(),
      }),
    );
    renderApp("/projects/shop/app/web/domains");

    fireEvent.click(await screen.findByRole("button", { name: "Add domain" }));
    fireEvent.change(await screen.findByLabelText("Hostname"), { target: { value: "old.example.test" } });
    // What is typed there no longer counts once it is out of sight.
    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "99999" } });
    fireEvent.click(screen.getByRole("switch", { name: /Send visitors on/ }));
    expect(screen.queryByLabelText("Port")).toBeNull();
    expect(screen.queryByRole("switch", { name: /Remove the path/ })).toBeNull();

    const add = within(dialog()).getByRole("button", { name: "Add" });
    fireEvent.click(add);
    expect(await screen.findByText(/Enter a full hostname other than this one/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Address they are sent to"), {
      target: { value: "shop-web.example.test" },
    });
    fireEvent.click(add);

    await waitFor(() =>
      expect(server.calls.filter((entry) => entry.method === "POST").map(({ body }) => body)).toEqual([
        expect.objectContaining({ host: "old.example.test", redirectTo: "shop-web.example.test", port: 80 }),
      ]),
    );
  });

  it("says where a domain sends its visitors, and never offers to make it the main one", async () => {
    const old = domain({
      id: "d2",
      host: "old.example.test",
      primary: false,
      redirectTo: "shop-web.example.test",
      url: "https://old.example.test/",
      internalUrl: "http://shop_web:8088/",
    });
    installFakeServer(base({ [DOMAINS]: { domains: [domain(), old] }, [PORTS]: { ports: [] } }));
    renderApp("/projects/shop/app/web/domains");

    expect(await screen.findByText("Visitors sent on to")).toBeTruthy();
    expect(screen.queryByText("http://shop_web:8088/")).toBeNull();
    expect(screen.queryByRole("button", { name: "Make this the main domain" })).toBeNull();

    // The main one has to open the service.
    fireEvent.click(screen.getAllByRole("button", { name: "Edit this domain" })[0] as HTMLElement);
    const sendOn = await screen.findByRole("switch", { name: /Send visitors on/ });
    expect((sendOn as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Make another one the main domain first/)).toBeTruthy();
  });

  it("checks the form before sending anything, and goes to the tab with the problem", async () => {
    const server = installFakeServer(base({ [DOMAINS]: { domains: [] }, [PORTS]: { ports: [] } }));
    renderApp("/projects/shop/app/web/domains");

    fireEvent.click(await screen.findByRole("button", { name: "Add domain" }));
    await screen.findByLabelText("Hostname");
    fireEvent.change(screen.getByLabelText("Hostname"), { target: { value: "not a host" } });
    fireEvent.change(screen.getByLabelText("Path"), { target: { value: "noslash" } });
    fireEvent.click(within(dialog()).getByRole("button", { name: "Add" }));

    expect(await screen.findByText("Enter a full hostname, such as app.example.com.")).toBeTruthy();
    expect(screen.getByText("A path starts with / and holds only URL path characters.")).toBeTruthy();

    // A wildcard without a resolver lands on the SSL tab.
    fireEvent.change(screen.getByLabelText("Hostname"), { target: { value: "wild.example.test" } });
    fireEvent.change(screen.getByLabelText("Path"), { target: { value: "/" } });
    fireEvent.mouseDown(screen.getByRole("tab", { name: "SSL" }), { button: 0 });
    fireEvent.click(await screen.findByRole("switch", { name: /Wildcard/ }));
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Details" }), { button: 0 });
    fireEvent.click(within(dialog()).getByRole("button", { name: "Add" }));

    expect(
      await screen.findByText(
        "A wildcard certificate needs a named resolver that can do DNS challenges. If you imported one, name letsencrypt.",
      ),
    ).toBeTruthy();
    expect(server.calls.filter((entry) => entry.method === "POST")).toHaveLength(0);
  });

  it("shows a taken hostname on the field, and keeps the dialog open", async () => {
    installFakeServer(
      base({
        [DOMAINS]: { domains: [] },
        [PORTS]: { ports: [] },
        "POST /projects/shop/services/web/domains": withStatus(409, {
          error: {
            code: "domain_taken",
            message: "Another service already uses this hostname on this path",
            fields: { host: "Another service already uses this hostname on this path" },
          },
        }),
      }),
    );
    renderApp("/projects/shop/app/web/domains");

    fireEvent.click(await screen.findByRole("button", { name: "Add domain" }));
    await screen.findByLabelText("Hostname");
    fireEvent.change(screen.getByLabelText("Hostname"), { target: { value: "taken.example.test" } });
    fireEvent.click(within(dialog()).getByRole("button", { name: "Add" }));

    expect(await screen.findByText("This hostname and path are already taken.")).toBeTruthy();
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("adds middleware rows, and refuses to save a blank one", async () => {
    const server = installFakeServer(
      base({
        [DOMAINS]: { domains: [] },
        [PORTS]: { ports: [] },
        "POST /projects/shop/services/web/domains": domain(),
      }),
    );
    renderApp("/projects/shop/app/web/domains");

    fireEvent.click(await screen.findByRole("button", { name: "Add domain" }));
    await screen.findByLabelText("Hostname");
    fireEvent.change(screen.getByLabelText("Hostname"), { target: { value: "app.example.test" } });

    fireEvent.mouseDown(screen.getByRole("tab", { name: "Middlewares" }), { button: 0 });
    fireEvent.click(await screen.findByRole("button", { name: "Add middleware" }));
    fireEvent.click(screen.getByRole("button", { name: "Add middleware" }));
    expect(screen.getAllByLabelText(/^Middleware \d/)).toHaveLength(2);

    fireEvent.click(within(dialog()).getByRole("button", { name: "Add" }));
    expect(await screen.findByText(/Each middleware needs a name/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Remove middleware 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove middleware 1" }));
    fireEvent.click(within(dialog()).getByRole("button", { name: "Add" }));

    await waitFor(() => expect(server.calls.some((entry) => entry.method === "POST")).toBe(true));
    expect(server.calls.find((entry) => entry.method === "POST")?.body).toMatchObject({ middlewares: [] });
  });

  it("lists the image's ports, or says there are none", async () => {
    const server = installFakeServer(base({ [DOMAINS]: { domains: [] }, [PORTS]: { ports: [] } }));
    renderApp("/projects/shop/app/web/domains");

    fireEvent.click(await screen.findByRole("button", { name: "Add domain" }));
    await screen.findByLabelText("Hostname");
    fireEvent.pointerDown(screen.getByRole("button", { name: "Choose" }), { button: 0 });
    expect(await screen.findByText("No suggestions yet")).toBeTruthy();
    expect(server.calls.some((entry) => entry.path.endsWith("/exposed-ports"))).toBe(true);
  });

  it("fills in the port when a suggestion is chosen", async () => {
    installFakeServer(base({ [DOMAINS]: { domains: [] }, [PORTS]: { ports: [8080, 9000] } }));
    renderApp("/projects/shop/app/web/domains");

    fireEvent.click(await screen.findByRole("button", { name: "Add domain" }));
    await screen.findByLabelText("Hostname");
    fireEvent.pointerDown(screen.getByRole("button", { name: "Choose" }), { button: 0 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "9000" }));

    expect((screen.getByLabelText("Port") as HTMLInputElement).value).toBe("9000");
  });

  it("puts what listens now before what the image declares, and leaves out what only the app reaches", async () => {
    installFakeServer(
      base({
        [DOMAINS]: { domains: [] },
        [PORTS]: {
          ports: [80],
          listening: [
            { port: 3000, reach: "everywhere" },
            { port: 9229, reach: "itself" },
          ],
        },
      }),
    );
    renderApp("/projects/shop/app/web/domains");

    fireEvent.click(await screen.findByRole("button", { name: "Add domain" }));
    await screen.findByLabelText("Hostname");
    fireEvent.pointerDown(screen.getByRole("button", { name: "Choose" }), { button: 0 });

    await screen.findByRole("menuitem", { name: /3000/ });
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "3000listens now",
      "80",
    ]);
  });

  it("starts one more domain from the port of the main one", async () => {
    installFakeServer(
      base({
        [DOMAINS]: {
          domains: [domain({ id: "d2", primary: false, port: 9000 }), domain({ port: 3000 })],
        },
        [PORTS]: { ports: [] },
      }),
    );
    renderApp("/projects/shop/app/web/domains");

    fireEvent.click(await screen.findByRole("button", { name: "Add domain" }));
    await screen.findByLabelText("Hostname");
    expect((screen.getByLabelText("Port") as HTMLInputElement).value).toBe("3000");
  });

  it("edits a domain with its current values", async () => {
    const existing = domain({
      path: "/api",
      port: 3000,
      destinationProtocol: "https",
      certificateResolver: "cloudflare",
      middlewares: ["rate-limit"],
    });
    const server = installFakeServer(
      base({
        [DOMAINS]: { domains: [existing] },
        [PORTS]: { ports: [] },
        "PUT /projects/shop/services/web/domains/d1": existing,
      }),
    );
    renderApp("/projects/shop/app/web/domains");

    fireEvent.click(await screen.findByRole("button", { name: "Edit this domain" }));
    expect(((await screen.findByLabelText("Hostname")) as HTMLInputElement).value).toBe(
      "shop-web.example.test",
    );
    expect((screen.getByLabelText("Path") as HTMLInputElement).value).toBe("/api");
    expect((screen.getByLabelText("Port") as HTMLInputElement).value).toBe("3000");

    fireEvent.mouseDown(screen.getByRole("tab", { name: "SSL" }), { button: 0 });
    expect(((await screen.findByLabelText(/Certificate resolver/)) as HTMLInputElement).value).toBe(
      "cloudflare",
    );

    fireEvent.click(within(dialog()).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Domain updated")).toBeTruthy();
    expect(server.calls.find((entry) => entry.method === "PUT")?.body).toMatchObject({
      path: "/api",
      port: 3000,
      destinationProtocol: "https",
      certificateResolver: "cloudflare",
      middlewares: ["rate-limit"],
    });
  });

  it("asks before deleting, and tells the server only after that", async () => {
    const server = installFakeServer(
      base({
        [DOMAINS]: { domains: [domain()] },
        "DELETE /projects/shop/services/web/domains/d1": { id: "d1" },
      }),
    );
    renderApp("/projects/shop/app/web/domains");

    fireEvent.click(await screen.findByRole("button", { name: "Delete this domain" }));
    expect(await screen.findByText("Delete this domain?")).toBeTruthy();
    expect(server.calls.some((entry) => entry.method === "DELETE")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Delete domain" }));
    expect(await screen.findByText("Domain deleted")).toBeTruthy();
    expect(server.calls.some((entry) => entry.method === "DELETE")).toBe(true);
  });

  it("asks before moving the star", async () => {
    const other = domain({
      id: "d2",
      host: "two.example.test",
      primary: false,
      url: "https://two.example.test/",
    });
    const server = installFakeServer(
      base({
        [DOMAINS]: { domains: [domain(), other] },
        "POST /projects/shop/services/web/domains/d2/primary": { ...other, primary: true },
      }),
    );
    renderApp("/projects/shop/app/web/domains");

    fireEvent.click(await screen.findByRole("button", { name: "Make this the main domain" }));
    fireEvent.click(await screen.findByRole("button", { name: "Make main" }));

    expect(await screen.findByText("Main domain changed")).toBeTruthy();
    expect(server.calls.some((entry) => entry.path.endsWith("/primary"))).toBe(true);
  });

  it("has no open link for a wildcard, which has no single address", async () => {
    installFakeServer(
      base({
        [DOMAINS]: {
          domains: [domain({ wildcard: true, primary: false, url: "https://*.shop-web.example.test/" })],
        },
      }),
    );
    renderApp("/projects/shop/app/web/domains");

    await screen.findByText("Wildcard");
    expect(screen.queryByRole("link", { name: "Open this address" })).toBeNull();
  });
});

const rule = {
  id: "r1",
  enabled: true,
  regex: "^http://host/old(.*)",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal text of a replacement template
  replacement: "http://host/new${1}",
  permanent: false,
};
const REDIRECTS = "GET /projects/shop/services/web/redirects";

describe("the redirects tab", () => {
  it("offers to add one when there are none", async () => {
    installFakeServer(base({ [REDIRECTS]: { redirects: [] } }));
    renderApp("/projects/shop/app/web/redirects");

    expect(await screen.findByText("No redirects yet")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add redirect" })).toBeTruthy();
  });

  it("shows each rule, and a disabled one visibly", async () => {
    installFakeServer(
      base({ [REDIRECTS]: { redirects: [rule, { ...rule, id: "r2", enabled: false, permanent: true }] } }),
    );
    renderApp("/projects/shop/app/web/redirects");

    expect(await screen.findByText("Off")).toBeTruthy();
    expect(screen.getByText("Temporary (302)")).toBeTruthy();
    expect(screen.getByText("Permanent (301)")).toBeTruthy();
  });

  it("fills the form from an example and creates the rule", async () => {
    const server = installFakeServer(
      base({ [REDIRECTS]: { redirects: [] }, "POST /projects/shop/services/web/redirects": rule }),
    );
    renderApp("/projects/shop/app/web/redirects");

    fireEvent.click(await screen.findByRole("button", { name: "Add redirect" }));
    await screen.findByLabelText("Regular expression");
    fireEvent.pointerDown(screen.getByRole("button", { name: "Start from an example" }), { button: 0 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Old path to new path" }));

    expect((screen.getByLabelText("Regular expression") as HTMLInputElement).value).toBe("^(.*)/old-path");
    fireEvent.click(within(dialog()).getByRole("button", { name: "Add" }));

    expect(await screen.findByText("Redirects updated")).toBeTruthy();
    expect(server.calls.find((entry) => entry.method === "POST")?.body).toEqual({
      enabled: true,
      regex: "^(.*)/old-path",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal text of a replacement template
      replacement: "${1}/new-path",
      permanent: false,
    });
  });

  it("refuses a pattern Traefik couldn't compile, before sending it", async () => {
    const server = installFakeServer(base({ [REDIRECTS]: { redirects: [] } }));
    renderApp("/projects/shop/app/web/redirects");

    fireEvent.click(await screen.findByRole("button", { name: "Add redirect" }));
    fireEvent.change(await screen.findByLabelText("Regular expression"), { target: { value: "(?=x)" } });
    fireEvent.change(screen.getByLabelText("Replacement"), { target: { value: "/y" } });
    fireEvent.click(within(dialog()).getByRole("button", { name: "Add" }));

    expect(
      await screen.findByText("Enter a regular expression Traefik can compile, with no spaces."),
    ).toBeTruthy();
    expect(server.calls.some((entry) => entry.method === "POST")).toBe(false);
  });

  it("deletes after asking", async () => {
    const server = installFakeServer(
      base({
        [REDIRECTS]: { redirects: [rule] },
        "DELETE /projects/shop/services/web/redirects/r1": { id: "r1" },
      }),
    );
    renderApp("/projects/shop/app/web/redirects");

    fireEvent.click(await screen.findByRole("button", { name: "Delete this redirect" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete redirect" }));

    expect(await screen.findByText("Redirect deleted")).toBeTruthy();
    expect(server.calls.some((entry) => entry.method === "DELETE")).toBe(true);
  });
});

const BASIC_AUTH = "GET /projects/shop/services/web/basic-auth";

describe("the security tab", () => {
  it("says the service is open when no one is listed", async () => {
    installFakeServer(base({ [BASIC_AUTH]: { entries: [] } }));
    renderApp("/projects/shop/app/web/security");

    expect(await screen.findByText("This service is open to everyone")).toBeTruthy();
  });

  it("shows a password only when asked, through the audited endpoint, and hides it without asking again", async () => {
    let reveals = 0;
    installFakeServer(
      base({
        [BASIC_AUTH]: { entries: [{ id: "a1", username: "probeuser", revealable: true }] },
        "POST /projects/shop/services/web/basic-auth/a1/reveal": () => {
          reveals += 1;
          return { value: "hunter2hunter2" };
        },
      }),
    );
    renderApp("/projects/shop/app/web/security");

    expect(await screen.findByText("probeuser")).toBeTruthy();
    expect(screen.getByText("Password hidden")).toBeTruthy();
    expect(screen.queryByText("hunter2hunter2")).toBeNull();
    expect(reveals).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "Show the password" }));
    expect(await screen.findByText("hunter2hunter2")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hide the password" }));
    expect(await screen.findByText("Password hidden")).toBeTruthy();
    expect(screen.queryByText("hunter2hunter2")).toBeNull();
    expect(reveals).toBe(1);
  });

  it("says why a password saved as a hash only cannot be shown, and offers a new one", async () => {
    const server = installFakeServer(
      base({ [BASIC_AUTH]: { entries: [{ id: "a1", username: "olduser", revealable: false }] } }),
    );
    renderApp("/projects/shop/app/web/security");

    expect(await screen.findByText(/Set before the panel kept passwords/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show the password" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Give a new one" }));
    expect(await screen.findByLabelText("Password")).toBeTruthy();
    expect(server.calls.some((entry) => entry.path.endsWith("/reveal"))).toBe(false);
  });

  it("needs both fields to create a user", async () => {
    const server = installFakeServer(base({ [BASIC_AUTH]: { entries: [] } }));
    renderApp("/projects/shop/app/web/security");

    fireEvent.click(await screen.findByRole("button", { name: "Add a user" }));
    await screen.findByLabelText("Username");
    fireEvent.click(within(dialog()).getByRole("button", { name: "Add" }));

    expect(await screen.findByText("Enter a username with no spaces or colons.")).toBeTruthy();
    expect(screen.getByText("Enter a password of up to 72 bytes.")).toBeTruthy();
    expect(server.calls.some((entry) => entry.method === "POST")).toBe(false);
  });

  it("creates a user", async () => {
    const server = installFakeServer(
      base({
        [BASIC_AUTH]: { entries: [] },
        "POST /projects/shop/services/web/basic-auth": { id: "a1", username: "bob", revealable: true },
      }),
    );
    renderApp("/projects/shop/app/web/security");

    fireEvent.click(await screen.findByRole("button", { name: "Add a user" }));
    fireEvent.change(await screen.findByLabelText("Username"), { target: { value: "bob" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "a secret" } });
    fireEvent.click(within(dialog()).getByRole("button", { name: "Add" }));

    expect(await screen.findByText("Basic authentication updated")).toBeTruthy();
    expect(server.calls.find((entry) => entry.method === "POST")?.body).toEqual({
      username: "bob",
      password: "a secret",
    });
  });

  it("leaves the password out of an edit when it stays blank", async () => {
    const server = installFakeServer(
      base({
        [BASIC_AUTH]: { entries: [{ id: "a1", username: "bob", revealable: true }] },
        "PUT /projects/shop/services/web/basic-auth/a1": { id: "a1", username: "robert", revealable: true },
      }),
    );
    renderApp("/projects/shop/app/web/security");

    fireEvent.click(await screen.findByRole("button", { name: "Edit this user" }));
    expect(((await screen.findByLabelText("Password")) as HTMLInputElement).value).toBe("");
    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "robert" } });
    fireEvent.click(within(dialog()).getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Basic authentication updated")).toBeTruthy();
    expect(server.calls.find((entry) => entry.method === "PUT")?.body).toEqual({ username: "robert" });
  });
});

const EXCEPTIONS = "GET /projects/shop/services/web/basic-auth-exceptions";
const ADD_EXCEPTION = "POST /projects/shop/services/web/basic-auth-exceptions";
const front = domain({
  id: "d2",
  host: "front.example.test",
  primary: false,
  url: "https://front.example.test/",
});
const listed = {
  exceptions: [
    { id: "x1", kind: "path", value: "/webform", domain: null },
    { id: "x2", kind: "domain", value: "d2", domain: "https://front.example.test/" },
  ],
};
const purposeState = (protection: boolean) => ({
  purpose: protection ? "staging" : "production",
  protection,
  domains: [],
  protectedCount: 0,
  totalCount: 0,
  problems: [],
  confirmation: "PUBLIC 0",
});
const withUser = { [BASIC_AUTH]: { entries: [{ id: "a1", username: "bob", revealable: true }] } };

describe("the security tab's exceptions", () => {
  it("stay out of the way while no one is asked for a password", async () => {
    installFakeServer(base({ [BASIC_AUTH]: { entries: [] }, [EXCEPTIONS]: { exceptions: [] } }));
    renderApp("/projects/shop/app/web/security");

    expect(await screen.findByText("This service is open to everyone")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Exceptions" })).toBeNull();
  });

  it("list each exception, a domain by its address, and say the server's own password still applies", async () => {
    installFakeServer(
      base({
        ...withUser,
        [EXCEPTIONS]: listed,
        [DOMAINS]: { domains: [domain(), front] },
        "GET /server-purpose": purposeState(true),
      }),
    );
    renderApp("/projects/shop/app/web/security");

    expect(await screen.findByRole("heading", { name: "Exceptions" })).toBeTruthy();
    expect(await screen.findByText("/webform")).toBeTruthy();
    expect(screen.getByText("https://front.example.test/")).toBeTruthy();
    expect(await screen.findByText(/still asked for the server's own password/)).toBeTruthy();
  });

  it("say nothing of the server's password on a production server", async () => {
    installFakeServer(
      base({ ...withUser, [EXCEPTIONS]: listed, "GET /server-purpose": purposeState(false) }),
    );
    renderApp("/projects/shop/app/web/security");

    expect(await screen.findByText("/webform")).toBeTruthy();
    expect(screen.queryByText(/still asked for the server's own password/)).toBeNull();
  });

  it("start on POST, the method a sent form uses, and add it on the path it is limited to", async () => {
    const server = installFakeServer(
      base({
        ...withUser,
        [EXCEPTIONS]: { exceptions: [] },
        [ADD_EXCEPTION]: { id: "x3", kind: "method", value: "POST", path: "/webform/*", domain: null },
      }),
    );
    renderApp("/projects/shop/app/web/security");

    expect(await screen.findByText("No exceptions: every request asks for the password.")).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Method" }).textContent).toBe("POST");
    fireEvent.click(screen.getByRole("button", { name: "Add an exception" }));

    // A method alone would open every page of most sites: it needs its path.
    expect(await screen.findByText(/Enter the path this method gets through on/)).toBeTruthy();
    expect(server.calls.some((entry) => entry.method === "POST")).toBe(false);

    fireEvent.change(screen.getByLabelText("On the path"), { target: { value: "/webform/*" } });
    fireEvent.click(screen.getByRole("button", { name: "Add an exception" }));

    expect(await screen.findByText("Exception added")).toBeTruthy();
    expect(server.calls.find((entry) => entry.method === "POST")?.body).toEqual({
      kind: "method",
      value: "POST",
      path: "/webform/*",
    });
  });

  it("show a method with its path in the list", async () => {
    installFakeServer(
      base({
        ...withUser,
        [EXCEPTIONS]: {
          exceptions: [{ id: "x4", kind: "method", value: "OPTIONS", path: "/api/*", domain: null }],
        },
      }),
    );
    renderApp("/projects/shop/app/web/security");

    expect(await screen.findByText("OPTIONS /api/*")).toBeTruthy();
  });

  it("offer only the domains no exception names, and send the one chosen by its id", async () => {
    const server = installFakeServer(
      base({
        ...withUser,
        [EXCEPTIONS]: listed,
        [DOMAINS]: { domains: [domain(), front] },
        [ADD_EXCEPTION]: { id: "x3", kind: "domain", value: "d1", domain: "https://shop-web.example.test/" },
      }),
    );
    renderApp("/projects/shop/app/web/security");

    fireEvent.click(await screen.findByRole("button", { name: "Domain" }));
    fireEvent.click(screen.getByRole("combobox", { name: "Domain" }));
    expect(await screen.findByRole("option", { name: "https://shop-web.example.test/" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "https://front.example.test/" })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: "https://shop-web.example.test/" }));
    fireEvent.click(screen.getByRole("button", { name: "Add an exception" }));

    expect(await screen.findByText("Exception added")).toBeTruthy();
    expect(server.calls.find((entry) => entry.method === "POST")?.body).toEqual({
      kind: "domain",
      value: "d1",
    });
  });

  it("check a path before sending it", async () => {
    const server = installFakeServer(base({ ...withUser, [EXCEPTIONS]: { exceptions: [] } }));
    renderApp("/projects/shop/app/web/security");

    fireEvent.click(await screen.findByRole("button", { name: "Path" }));
    fireEvent.change(screen.getByLabelText("Path"), { target: { value: "webform" } });
    fireEvent.click(screen.getByRole("button", { name: "Add an exception" }));

    expect(await screen.findByText(/Enter a path such as \/webform/)).toBeTruthy();
    expect(server.calls.some((entry) => entry.method === "POST")).toBe(false);
  });

  it("warn of one that can open more than it says, as it is typed", async () => {
    installFakeServer(base({ ...withUser, [EXCEPTIONS]: { exceptions: [] } }));
    renderApp("/projects/shop/app/web/security");

    fireEvent.click(await screen.findByRole("button", { name: "Path" }));
    fireEvent.change(screen.getByLabelText("Path"), { target: { value: "/index.php/*" } });
    expect(screen.getByText(/^This path goes through a script/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "IP range" }));
    expect(screen.queryByText(/^This path goes through a script/)).toBeNull();
    fireEvent.change(screen.getByLabelText("IP range"), { target: { value: "10.0.0.0/8" } });
    expect(screen.getByText(/^This address is internal/)).toBeTruthy();
  });

  it("ask before removing one, then remove it", async () => {
    const server = installFakeServer(
      base({
        ...withUser,
        [EXCEPTIONS]: listed,
        "DELETE /projects/shop/services/web/basic-auth-exceptions/x1": { id: "x1" },
      }),
    );
    renderApp("/projects/shop/app/web/security");

    const [first] = await screen.findAllByRole("button", { name: "Remove this exception" });
    fireEvent.click(first as HTMLElement);
    expect(await screen.findByText("/webform will ask for the password again.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));

    expect(await screen.findByText("Exception removed")).toBeTruthy();
    expect(server.calls.find((entry) => entry.method === "DELETE")?.path).toBe(
      "/projects/shop/services/web/basic-auth-exceptions/x1",
    );
  });

  it("say they change nothing once the last user is gone", async () => {
    installFakeServer(base({ [BASIC_AUTH]: { entries: [] }, [EXCEPTIONS]: listed }));
    renderApp("/projects/shop/app/web/security");

    expect(await screen.findByText(/these exceptions change nothing/)).toBeTruthy();
  });
});

const maintenance = {
  enabled: false,
  title: "",
  subtitle: "",
  customLogo: null,
  customCss: "",
  hideLogo: false,
  hideLinks: false,
};
const MAINTENANCE = "GET /projects/shop/services/web/maintenance";

describe("the domains an exception names", () => {
  it("are marked in the domains tab, and editing one warns that another name drops its exception", async () => {
    installFakeServer(base({ ...withUser, [EXCEPTIONS]: listed, [DOMAINS]: { domains: [domain(), front] } }));
    renderApp("/projects/shop/app/web/domains");

    expect(await screen.findByText("No basic auth")).toBeTruthy();
    expect(screen.getAllByText("No basic auth")).toHaveLength(1);
    const row = screen.getByText("No basic auth").closest("li");
    expect(row?.textContent).toContain("front.example.test");

    fireEvent.click(within(row as HTMLElement).getByRole("button", { name: "Edit this domain" }));
    expect(screen.queryByText(/its exception is removed/)).toBeNull();
    fireEvent.change(await screen.findByLabelText("Hostname"), { target: { value: "other.example.test" } });
    expect(await screen.findByText(/its exception is removed/)).toBeTruthy();
  });
});

describe("the maintenance tab", () => {
  it("starts off, and turns on with its fields", async () => {
    const saved = { ...maintenance, enabled: true, title: "Maint title", subtitle: "Back soon" };
    const server = installFakeServer(
      base({ [MAINTENANCE]: maintenance, "PUT /projects/shop/services/web/maintenance": saved }),
    );
    renderApp("/projects/shop/app/web/maintenance");

    const toggle = await screen.findByRole("switch", { name: /Show the maintenance page/ });
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(toggle);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Maint title" } });
    fireEvent.change(screen.getByLabelText("Subtitle"), { target: { value: "Back soon" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Maintenance page on")).toBeTruthy();
    expect(server.calls.find((entry) => entry.method === "PUT")?.body).toMatchObject({
      enabled: true,
      title: "Maint title",
      subtitle: "Back soon",
    });
  });

  it("says when the page is on", async () => {
    installFakeServer(base({ [MAINTENANCE]: { ...maintenance, enabled: true, title: "Down" } }));
    renderApp("/projects/shop/app/web/maintenance");

    expect(await screen.findByText("The maintenance page is on")).toBeTruthy();
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Down");
  });

  it("offers a retry when it can't load", async () => {
    installFakeServer(
      base({ [MAINTENANCE]: withStatus(500, { error: { code: "internal_error", message: "x" } }) }),
    );
    renderApp("/projects/shop/app/web/maintenance");

    expect(await screen.findByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("refuses CSS that would break out of its style element", async () => {
    const server = installFakeServer(base({ [MAINTENANCE]: maintenance }));
    renderApp("/projects/shop/app/web/maintenance");

    fireEvent.change(await screen.findByLabelText(/Custom CSS/), {
      target: { value: "</style><script>x</script>" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText("This CSS is too long or contains </style.")).toBeTruthy();
    expect(server.calls.some((entry) => entry.method === "PUT")).toBe(false);
  });

  it("removes a logo", async () => {
    const logo = "data:image/png;base64,iVBORw0KGgo=";
    const server = installFakeServer(
      base({
        [MAINTENANCE]: { ...maintenance, customLogo: logo },
        "PUT /projects/shop/services/web/maintenance": maintenance,
      }),
    );
    renderApp("/projects/shop/app/web/maintenance");

    await screen.findByAltText("The chosen logo");
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(screen.queryByAltText("The chosen logo")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(server.calls.some((entry) => entry.method === "PUT")).toBe(true));
    expect(server.calls.find((entry) => entry.method === "PUT")?.body).toMatchObject({ customLogo: null });
  });
});
