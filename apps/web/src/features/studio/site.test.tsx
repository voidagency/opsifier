// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type { StudioAppDetail, StudioEventPage, StudioLook, StudioSite } from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeRoute, installFakeServer, renderApp, resetApp, withStatus } from "../../testing/appHarness";
import { isLeftOut } from "./PreviewPane";
import { readSite, type SiteValues, siteValues } from "./SiteFields";

afterEach(resetApp);

const REPOSITORY = "https://git.example.com/team/theme";
const APP = "/projects/shop-copy/services/preview/studio";
const CONVERSATION = "11111111-1111-4111-8111-111111111111";

const SITE: StudioSite = {
  project: "shop-copy",
  service: "site",
  folders: [
    { from: "themes", to: "/srv/site/themes" },
    { from: "modules/own", to: "/srv/site/modules/own" },
  ],
  shows: null,
  host: null,
  refresh: "rm -rf var/cache/*",
  php: true,
};

const detail = (overrides: Partial<StudioAppDetail> = {}): StudioAppDetail => ({
  project: "shop-copy",
  service: "preview",
  workspaceDir: "/projects/theme",
  previewUrl: "https://shop-copy-preview.app.example.com",
  previewStatus: "running",
  agentMode: "own",
  agentStatus: "running",
  lastConversation: null,
  viewing: null,
  paused: null,
  repository: {
    host: "git.example.com",
    label: "git.example.com/team/theme",
    url: REPOSITORY,
    pushesTo: "studio/theme",
    madeFrom: "main",
    mergeUrl: null,
  },
  setup: null,
  site: SITE,
  siteStatus: "running",
  conversations: [],
  ...overrides,
});

const look = (overrides: Partial<StudioLook> = {}): StudioLook => ({
  repository: { host: "git.example.com", label: "git.example.com/team/theme", url: REPOSITORY },
  branch: "main",
  name: "theme",
  servers: [],
  places: [
    {
      project: "shop-copy",
      service: "front",
      stopped: false,
      port: 3000,
      address: "https://front.example.com",
    },
    {
      project: "shop-copy",
      service: "site",
      stopped: false,
      port: 8080,
      address: "https://site.example.com",
    },
    { project: "other-copy", service: "web", stopped: true, port: 80, address: null },
  ],
  ...overrides,
});

const base = (extra: FakeRoute = {}): FakeRoute => ({
  "GET /projects": { projects: [] },
  "GET /studio": {
    enabled: true,
    agentConfigured: true,
    canAddProjects: true,
    agentPerProject: true,
    apps: [detail()],
  },
  "GET /settings/studio": {
    enabled: true,
    agent: {
      project: "tools",
      service: "agent",
      url: "http://127.0.0.1:18000",
      keyFile: "/home/agent/api-key.txt",
      projectsDir: "/projects",
    },
    previewSignIn: false,
    agentPerProject: true,
  },
  "GET /studio/models": { active: null, models: [] },
  [`GET ${APP}`]: detail(),
  [`POST ${APP}/sync`]: {
    state: "current",
    branch: "studio/theme",
    pulled: 0,
    behind: 0,
    ahead: 0,
    changed: 0,
    blocking: [],
    previewRestarted: false,
    reason: null,
  },
  "POST /studio/projects": detail(),
  "POST /studio/projects/look": look(),
  ...extra,
});

type Server = ReturnType<typeof installFakeServer>;
const sent = (server: Server, method: string, path: string) =>
  server.calls.filter((call) => call.method === method && call.path === path).map((call) => call.body);

const choose = async (name: string, option: string) => {
  fireEvent.click(screen.getByRole("combobox", { name }));
  fireEvent.click(await screen.findByRole("option", { name: option }));
};
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const typedIn = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value;

const lookAt = async () => {
  fireEvent.click((await screen.findAllByRole("button", { name: "Add a project" }))[0] as HTMLElement);
  await screen.findByLabelText("Repository");
  type("Repository", REPOSITORY);
  fireEvent.click(screen.getByRole("button", { name: "Look at it" }));
  await screen.findByRole("heading", { name: "Add git.example.com/team/theme" });
};

describe("adding a project in a copied site", () => {
  it("has a site read folders of a repository that has nothing to run", async () => {
    const server = installFakeServer(base());
    renderApp("/studio");
    await lookAt();

    // Nothing to run there, and copies to work in: that is what such a repository is for.
    expect((screen.getByRole("radio", { name: /On a site of a copy/ }) as HTMLInputElement).checked).toBe(
      true,
    );
    expect(screen.queryByText("What its preview runs")).toBeNull();
    expect(screen.queryByLabelText("Variables")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(await screen.findByText("Choose a service of a copy.")).toBeTruthy();
    expect(screen.getByText(/Folders of the repository, one per line/)).toBeTruthy();

    await choose("Service of the copy", "other-copy/web");
    expect(screen.getByText("other-copy/web is stopped: deploy it to see the project there.")).toBeTruthy();
    await choose("Service of the copy", "shop-copy/site");
    type("Folders read from the repository", "themes\n./modules/own/");
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(await screen.findByText(/The full path of a folder, such as/)).toBeTruthy();
    type("Folder of the site", "/srv/site/");
    type("Command that shows a change", "rm -rf var/cache/*");
    // People see it through its front, whose port the copy says.
    await choose("What the preview shows", "front");
    expect(typedIn("Port of that service")).toBe("3000");
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() =>
      expect(sent(server, "POST", "/studio/projects")).toEqual([
        {
          repository: REPOSITORY,
          branch: "main",
          name: "theme",
          pushTo: "studio/theme",
          site: { ...SITE, shows: { service: "front", port: 3000 } },
        },
      ]),
    );
    // Nothing is installed there: what changes is what the site reads.
    expect(
      await screen.findByText(
        "theme is in the Studio. Its preview shows shop-copy/site, which now reads its folders from the repository.",
      ),
    ).toBeTruthy();
  });

  it("takes the place of one of its services, and says on that field why it can't", async () => {
    const setup = {
      directory: "apps/site",
      node: "24",
      install: null,
      command: "yarn dev",
      port: 3000,
      host: null,
    };
    const server = installFakeServer(
      base({
        "POST /studio/projects/look": look({
          servers: [
            {
              directory: "apps/site",
              packageName: "site",
              framework: "Next.js",
              setup: { ...setup, node: "24" },
            },
          ],
        }),
        "POST /studio/projects": withStatus(409, {
          error: {
            code: "studio_place_busy",
            message: "Work is still running on shop-copy/front.",
            fields: { inPlaceOf: "Work is still running on it" },
          },
        }),
      }),
    );
    renderApp("/studio");
    await lookAt();

    expect((screen.getByRole("radio", { name: /In a project of its own/ }) as HTMLInputElement).checked).toBe(
      true,
    );
    expect(screen.queryByRole("combobox", { name: "Service of the copy" })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /In place of a service of a copy/ }));
    await choose("Service of the copy", "shop-copy/front");
    expect(screen.getByText(/It keeps the variables of the service/)).toBeTruthy();
    type("Variables", "API_URL=http://shop_site:8080");
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    const reason = await screen.findByText(/Work is still running on this service: wait/);
    expect(reason.closest("[data-invalid]")?.textContent).toContain("Service of the copy");
    expect(sent(server, "POST", "/studio/projects")).toEqual([
      {
        repository: REPOSITORY,
        branch: "main",
        name: "theme",
        pushTo: "studio/theme",
        setup,
        env: "API_URL=http://shop_site:8080",
        inPlaceOf: { project: "shop-copy", service: "front" },
      },
    ]);
  });

  it("says how to get there when no project was copied yet", async () => {
    installFakeServer(base({ "POST /studio/projects/look": look({ places: [] }) }));
    renderApp("/studio");
    await lookAt();
    expect(screen.getByText(/duplicate that project first/)).toBeTruthy();
    expect(screen.queryByText("Where its preview runs")).toBeNull();
  });
});

describe("the folders a site reads, as people type them", () => {
  const t = ((key: string) => key) as unknown as Parameters<typeof readSite>[1];
  const read = (values: Partial<SiteValues>) => readSite({ ...siteValues(SITE), ...values }, t);

  it("reads back what it wrote, wherever the folders go", () => {
    const { project: _project, service: _service, ...asked } = SITE;
    expect(siteValues(SITE)).toMatchObject({
      "site.base": "/srv/site",
      "site.folders": "themes\nmodules/own",
    });
    expect(read({}).site).toEqual(asked);
    for (const folders of [
      [{ from: "", to: "/srv/depot" }],
      [
        { from: "web/theme", to: "/srv/site/theme" },
        { from: "lib", to: "/opt/lib" },
      ],
      [
        { from: "themes", to: "/themes" },
        { from: "", to: "/srv/depot" },
      ],
    ]) {
      const values = siteValues({ ...SITE, folders, shows: { service: "front", port: 3000 }, php: false });
      expect(readSite(values, t).site).toEqual({
        ...asked,
        folders,
        shows: { service: "front", port: 3000 },
        php: false,
      });
    }
  });

  it("refuses each field for what is wrong with it", () => {
    const errorsOf = (values: Partial<SiteValues>) => Object.keys(read(values).errors ?? {});
    expect(errorsOf({ "site.folders": "" })).toEqual(["site.folders"]);
    expect(errorsOf({ "site.folders": "../elsewhere" })).toEqual(["site.folders"]);
    expect(errorsOf({ "site.folders": ".git" })).toEqual(["site.folders"]);
    // One inside another.
    expect(errorsOf({ "site.folders": "themes\nthemes/custom" })).toEqual(["site.folders"]);
    expect(errorsOf({ "site.base": "" })).toEqual(["site.base"]);
    expect(errorsOf({ "site.base": "", "site.folders": "themes -> /srv/themes" })).toEqual([]);
    expect(errorsOf({ "site.base": "srv/site" })).toEqual(["site.folders"]);
    expect(errorsOf({ "site.refresh": "x".repeat(501) })).toEqual(["site.refresh"]);
    expect(errorsOf({ "site.shows": "front", "site.port": "" })).toEqual(["site.port"]);
    expect(errorsOf({ "site.host": "not a name" })).toEqual(["site.host"]);
    expect(read({ "site.refresh": " " }).site?.refresh).toBeNull();
  });
});

describe("a project on a site that keeps its image", () => {
  const frame = () => screen.findByTitle("Live preview of preview");

  it("has the site show its files as they are, then loads its page again", async () => {
    const server = installFakeServer(
      base({ [`POST ${APP}/refresh`]: { ok: true, code: 0, output: "Caches emptied\n" } }),
    );
    renderApp("/studio/shop-copy/preview");
    const before = await frame();
    fireEvent.click(screen.getByRole("button", { name: "Refresh the site" }));

    await waitFor(async () => expect(await frame()).not.toBe(before));
    expect(sent(server, "POST", `${APP}/refresh`)).toHaveLength(1);
    expect(screen.queryByText("Caches emptied")).toBeNull();
  });

  it("shows what the command printed when it fails, until it is put away", async () => {
    const server = installFakeServer(
      base({ [`POST ${APP}/refresh`]: { ok: false, code: 3, output: "No database there\n" } }),
    );
    renderApp("/studio/shop-copy/preview");
    await frame();
    fireEvent.click(screen.getByRole("button", { name: "Refresh the site" }));
    expect(await screen.findByText("The command that shows a change failed, with code 3.")).toBeTruthy();
    expect(screen.getByText("No database there")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Put this away" }));
    expect(screen.queryByText("No database there")).toBeNull();

    server.set({
      [`POST ${APP}/refresh`]: withStatus(409, {
        error: { code: "studio_site_not_back", message: "It is not back yet." },
      }),
    });
    fireEvent.click(screen.getByRole("button", { name: "Refresh the site" }));
    expect(await screen.findByText(/had to start again to find the project's folders/)).toBeTruthy();
  });

  it("does so by itself once the agent has finished working", async () => {
    const events = (status: StudioEventPage["status"]): StudioEventPage => ({
      items: [],
      cursor: "e1",
      status,
      title: "The title",
      model: null,
      more: false,
      asleep: false,
    });
    const conversation = {
      id: CONVERSATION,
      title: "The title",
      createdBy: "admin@example.com",
      createdAt: "2026-11-15T12:00:00.000Z",
      updatedAt: "2026-11-15T12:05:00.000Z",
      readOnly: false,
    };
    const server = installFakeServer(
      base({
        [`GET ${APP}`]: detail({ conversations: [conversation] }),
        [`GET ${APP}/versions`]: { versions: [], viewing: null },
        [`GET ${APP}/conversations/${CONVERSATION}/events`]: events("running"),
        [`POST ${APP}/refresh`]: { ok: true, code: 0, output: "" },
      }),
    );
    renderApp("/studio/shop-copy/preview");
    const before = await frame();
    await waitFor(() => expect(server.calls.some((call) => call.path.endsWith("/events"))).toBe(true));
    expect(sent(server, "POST", `${APP}/refresh`)).toEqual([]);

    server.set({ [`GET ${APP}/conversations/${CONVERSATION}/events`]: events("finished") });
    await waitFor(() => expect(sent(server, "POST", `${APP}/refresh`)).toHaveLength(1), { timeout: 8_000 });
    await waitFor(async () => expect(await frame()).not.toBe(before));
  }, 15_000);

  it("says where to go when the site is stopped, or gone", async () => {
    const server = installFakeServer(base({ [`GET ${APP}`]: detail({ siteStatus: "stopped" }) }));
    renderApp("/studio/shop-copy/preview");
    expect(await screen.findByText(/shop-copy\/site is stopped: there is nothing to show/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open the service" }).getAttribute("href")).toBe(
      "/projects/shop-copy/services/site",
    );

    server.set({ [`GET ${APP}`]: detail({ siteStatus: null }) });
    resetApp();
    installFakeServer(base({ [`GET ${APP}`]: detail({ siteStatus: null }) }));
    renderApp("/studio/shop-copy/preview");
    expect(await screen.findByText(/shop-copy\/site, the site this project shows, is gone/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open the service" })).toBeNull();
  });

  it("changes what the site reads", async () => {
    const server = installFakeServer(
      base({
        [`PUT ${APP}/site`]: detail(),
        "GET /projects/shop-copy": {
          name: "shop-copy",
          createdAt: "2026-11-15T12:00:00.000Z",
          services: [],
        },
      }),
    );
    renderApp("/studio/shop-copy/preview");
    await frame();
    fireEvent.click(screen.getByRole("button", { name: "What the site reads from the project" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(/shop-copy\/site is deployed again/)).toBeTruthy();
    expect(typedIn("Folder of the site")).toBe("/srv/site");
    type("Folders read from the repository", "themes\nweb/lib -> /opt/lib");
    fireEvent.click(dialog.getByRole("checkbox", { name: /PHP looks at its files/ }));
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(sent(server, "PUT", `${APP}/site`)).toEqual([
        {
          site: {
            folders: [
              { from: "themes", to: "/srv/site/themes" },
              { from: "web/lib", to: "/opt/lib" },
            ],
            shows: null,
            host: null,
            refresh: "rm -rf var/cache/*",
            php: false,
          },
        },
      ]),
    );
  });

  it("says what stays and what goes when it is taken out", async () => {
    const setup = {
      directory: "",
      node: "24" as const,
      install: null,
      command: "yarn dev",
      port: 3000,
      host: null,
    };
    const list = (app: StudioAppDetail) => ({
      enabled: true,
      agentConfigured: true,
      canAddProjects: true,
      agentPerProject: true,
      apps: [app],
    });
    installFakeServer(base());
    renderApp("/studio");
    fireEvent.click(await screen.findByRole("button", { name: "Delete theme" }));
    expect(await screen.findByText(/shop-copy\/site stays, as the rest of the copy does/)).toBeTruthy();

    resetApp();
    installFakeServer(
      base({ "GET /studio": list(detail({ service: "front", setup, site: null, siteStatus: null })) }),
    );
    renderApp("/studio");
    fireEvent.click(await screen.findByRole("button", { name: "Delete theme" }));
    expect(
      await screen.findByText(/with shop-copy\/front, the service whose place its preview took/),
    ).toBeTruthy();

    resetApp();
    installFakeServer(
      base({
        "GET /studio": list(detail({ project: "studio-theme", setup, site: null, siteStatus: null })),
      }),
    );
    renderApp("/studio");
    fireEvent.click(await screen.findByRole("button", { name: "Delete theme" }));
    expect(await screen.findByText(/with the Opsifier project the Studio made for it/)).toBeTruthy();
  });
});

it("knows which previews a browser leaves out of the panel's page", () => {
  expect(isLeftOut("http://preview.example.com", { protocol: "https:" })).toBe(true);
  expect(isLeftOut("https://preview.example.com", { protocol: "https:" })).toBe(false);
  expect(isLeftOut("http://preview.example.com", { protocol: "http:" })).toBe(false);
  expect(isLeftOut(null, { protocol: "https:" })).toBe(false);
});
