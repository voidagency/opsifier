// @vitest-environment jsdom
import "../../../testing/browser-stubs";
import type {
  DomainEntry,
  RegistryOverview,
  RegistryShare,
  RegistryShares,
  ServiceDetail,
} from "@opsifier/contract";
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

const SERVICE = "/projects/tools/services/images";
const SHARES = `${SERVICE}/registry/projects`;
const PAGE = "/projects/tools/registry/images";
const ADDRESS = "registry.example.com";
const LONG_AGO = "2026-01-01T00:00:00.000Z";

const detail: ServiceDetail = {
  projectName: "tools",
  name: "images",
  type: "registry",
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
  primaryUrl: `https://${ADDRESS}/`,
  pendingChanges: false,
  answering: null,
};

const overview = (overrides: Partial<RegistryOverview> = {}): RegistryOverview => ({
  state: "answering",
  settings: "applied",
  address: ADDRESS,
  otherAddresses: [],
  https: true,
  images: 2,
  lastPushedAt: LONG_AGO,
  usedBytes: 1,
  freeBytes: 1,
  disk: "server",
  accesses: { total: 0, ended: 0 },
  copyOf: null,
  ...overrides,
});

const share = (project: string | null, overrides: Partial<RegistryShare> = {}): RegistryShare => ({
  project,
  images: ["team/*"],
  services: 0,
  relying: 0,
  ...overrides,
});

const shares = (overrides: Partial<RegistryShares> = {}): RegistryShares => ({
  shares: [],
  hidden: 0,
  addresses: [{ host: ADDRESS, services: 0 }],
  missing: [],
  projects: ["shop", "site"],
  everywhere: true,
  ...overrides,
});

const domain: DomainEntry = {
  id: "d1",
  host: ADDRESS,
  path: "/",
  stripPath: false,
  redirectTo: null,
  port: 5000,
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
  url: `https://${ADDRESS}/`,
  internalUrl: "http://tools_images:5000/",
};

const routes = (extra: FakeRoute = {}): FakeRoute => ({
  "GET /projects": { projects: [{ name: "tools", createdAt: LONG_AGO, services: [] }] },
  [`GET ${SERVICE}`]: detail,
  [`GET ${SERVICE}/registry`]: overview(),
  [`GET ${SERVICE}/registry/accesses`]: { accesses: [] },
  [`GET ${SERVICE}/domains`]: { domains: [domain] },
  [`GET ${SHARES}`]: shares(),
  ...extra,
});

const button = (name: string | RegExp) => screen.findByRole("button", { name });
const puts = (server: ReturnType<typeof installFakeServer>) =>
  server.calls.filter(({ method, path }) => method === "PUT" && path === SHARES).map(({ body }) => body);

async function choose(dialog: ReturnType<typeof within>, option: string) {
  fireEvent.keyDown(dialog.getByLabelText("Project"), { key: "Enter" });
  fireEvent.click(await screen.findByRole("option", { name: option }));
}

const openMenu = async (project: string, entry: string) => {
  fireEvent.pointerDown(await button(`Actions for ${project}`), { button: 0 });
  fireEvent.click(await screen.findByRole("menuitem", { name: entry }));
};

describe("the projects a registry is open to", () => {
  it("are none to start with, and one is chosen from a list with its images", async () => {
    const server = installFakeServer(
      routes({ [`PUT ${SHARES}`]: { ...shares({ shares: [share("site")] }), settings: "applied" } }),
    );
    renderApp(`${PAGE}/accesses`);

    expect(await screen.findByText(/It is open to none of them yet/)).toBeTruthy();
    fireEvent.click(await button("Open to a project"));
    const dialog = within(await screen.findByRole("dialog", { name: "Open to a project" }));
    fireEvent.click(dialog.getByRole("button", { name: "Open" }));
    expect(await dialog.findByText("Choose a project, or all of them.")).toBeTruthy();
    expect(dialog.getByText("Name at least one image.")).toBeTruthy();
    expect(puts(server)).toEqual([]);

    await choose(dialog, "site");
    // What is pasted from a service has the address in front.
    fireEvent.change(dialog.getByLabelText("Images"), {
      target: { value: `${ADDRESS}/team/*\nbase/php` },
    });
    server.set({ [`GET ${SHARES}`]: shares({ shares: [share("site")] }) });
    fireEvent.click(dialog.getByRole("button", { name: "Open" }));

    expect(await screen.findByText("site can take these images")).toBeTruthy();
    expect(puts(server)).toEqual([{ project: "site", images: ["team/*", "base/php"] }]);
    expect(await button("Actions for site")).toBeTruthy();
  });

  it("can be all of them at once, those made later included", async () => {
    const server = installFakeServer(
      routes({ [`PUT ${SHARES}`]: { ...shares({ shares: [share(null)] }), settings: "stopped" } }),
    );
    renderApp(`${PAGE}/accesses`);

    fireEvent.click(await button("Open to a project"));
    const dialog = within(await screen.findByRole("dialog", { name: "Open to a project" }));
    await choose(dialog, "Every project");
    expect(dialog.getByText("Those made later included.")).toBeTruthy();
    fireEvent.change(dialog.getByLabelText("Images"), { target: { value: "team/*" } });
    fireEvent.click(dialog.getByRole("button", { name: "Open" }));

    expect(
      await screen.findByText("Every project can take these images when the registry starts"),
    ).toBeTruthy();
    expect(puts(server)).toEqual([{ project: null, images: ["team/*"] }]);
  });

  it("are listed with their images and their services, and what is not shown is said", async () => {
    installFakeServer(
      routes({
        [`GET ${SHARES}`]: shares({
          shares: [share(null, { images: ["*"], services: 4 }), share("site", { services: 1 })],
          hidden: 2,
          missing: ["front"],
        }),
      }),
    );
    renderApp(`${PAGE}/accesses`);

    expect((await screen.findAllByText("Every image")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("4 services").length).toBeGreaterThan(0);
    expect(screen.getAllByText("1 service").length).toBeGreaterThan(0);
    expect(screen.getByText("It is also open to 2 projects you have no part in.")).toBeTruthy();
    expect(screen.getByText("No answer from front: the services there are not counted.")).toBeTruthy();
  });

  it("change what they can take, and only that", async () => {
    const before = shares({ shares: [share("site", { images: ["team/*", "base/php"] })] });
    const server = installFakeServer(
      routes({ [`GET ${SHARES}`]: before, [`PUT ${SHARES}`]: { ...before, settings: "applied" } }),
    );
    renderApp(`${PAGE}/accesses`);

    await openMenu("site", "Change");
    const dialog = within(await screen.findByRole("dialog", { name: "What site can take" }));
    const images = dialog.getByLabelText("Images") as HTMLTextAreaElement;
    await waitFor(() => expect(images.value).toBe("team/*\nbase/php"));
    expect(dialog.queryByLabelText("Project")).toBeNull();
    fireEvent.change(images, { target: { value: "team/*" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(puts(server)).toEqual([{ project: "site", images: ["team/*"] }]));
  });

  it.each([
    [2, /^2 services have no other way to take their image/],
    [1, /^1 service has no other way to take its image/],
    [0, /^No service depends on it/],
  ])("say that %d services are left without, before it is taken back", async (relying, words) => {
    const before = shares({ shares: [share("site", { services: 3, relying })] });
    const server = installFakeServer(
      routes({ [`GET ${SHARES}`]: before, [`PUT ${SHARES}`]: { ...shares(), settings: "applied" } }),
    );
    renderApp(`${PAGE}/accesses`);

    await openMenu("site", "Take back");
    const dialog = within(await screen.findByRole("dialog", { name: "Take this registry back from site?" }));
    expect(dialog.getByText(words)).toBeTruthy();
    expect(puts(server)).toEqual([]);
    fireEvent.click(dialog.getByRole("button", { name: "Take back" }));

    await waitFor(() => expect(puts(server)).toEqual([{ project: "site", images: [] }]));
    // The one of the case before this may still be on the screen.
    expect((await screen.findAllByText("site can't take its images any more")).length).toBeGreaterThan(0);
  });

  it("shows why one could not be opened, and keeps what was typed", async () => {
    installFakeServer(
      routes({
        [`PUT ${SHARES}`]: withStatus(403, { error: { code: "registry_share_forbidden", message: "No." } }),
      }),
    );
    renderApp(`${PAGE}/accesses`);

    fireEvent.click(await button("Open to a project"));
    const dialog = within(await screen.findByRole("dialog", { name: "Open to a project" }));
    await choose(dialog, "shop");
    fireEvent.change(dialog.getByLabelText("Images"), { target: { value: "team/*" } });
    fireEvent.click(dialog.getByRole("button", { name: "Open" }));

    expect(await dialog.findByText(/You can open a registry to the projects you work on/)).toBeTruthy();
    expect((dialog.getByLabelText("Images") as HTMLTextAreaElement).value).toBe("team/*");
  });
});

describe("an address of a registry that is about to go", () => {
  const used = { [`GET ${SHARES}`]: shares({ addresses: [{ host: ADDRESS, services: 3 }] }) };

  it("says how many services take their image there, before it is deleted", async () => {
    installFakeServer(routes(used));
    renderApp(`${PAGE}/domains`);

    fireEvent.click(await button("Delete this domain"));
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      await dialog.findByText(/^3 services of this panel take their image under this name/),
    ).toBeTruthy();
  });

  it("says so too when another name is written in its place", async () => {
    installFakeServer(routes(used));
    renderApp(`${PAGE}/domains`);

    fireEvent.click(await button("Edit this domain"));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.queryByText(/take their image under this name/)).toBeNull();
    fireEvent.change(dialog.getByLabelText(/Host/), { target: { value: "images.example.com" } });
    expect(
      await dialog.findByText(/^3 services of this panel take their image under this name/),
    ).toBeTruthy();
  });

  it("says nothing when no service does", async () => {
    installFakeServer(routes());
    renderApp(`${PAGE}/domains`);

    fireEvent.click(await button("Delete this domain"));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(/stops answering right away/)).toBeTruthy();
    expect(dialog.queryByText(/under this name\. (It keeps|They keep)/)).toBeNull();
  });
});
