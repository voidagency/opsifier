// @vitest-environment jsdom
import "../../testing/browser-stubs";
import {
  type ActionEntry,
  actionsTopic,
  type CheckedDeploy,
  type CheckedDeployDetail,
  type CheckedDeploysDocument,
  type CheckedPage,
  type CheckedPageView,
  type DeploymentEntry,
  type ImagesToPull,
  type PageProblem,
  type ServiceDetail,
  type TagsToPull,
  type TagToPull,
} from "@opsifier/contract";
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

afterEach(resetApp);

const SERVICE = "/projects/shop/services/web";
const PATH = `${SERVICE}/checked-deploys`;
const PAGE = "/projects/shop/app/web";
const TAB = `${PAGE}/deployments`;

const service = (overrides: Partial<ServiceDetail> = {}): ServiceDetail => ({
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
  source: { type: "image", image: "shop/web:2.4.0", username: null, hasPassword: false },
  notes: "",
  notesHidden: false,
  stopped: false,
  primaryUrl: "https://shop.example.test",
  pendingChanges: false,
  answering: true,
  ...overrides,
});

const kept: CheckedDeploy = {
  id: "c1",
  status: "kept",
  reason: null,
  detail: null,
  tag: null,
  image: "shop/web:2.4.0",
  made: null,
  requestKey: null,
  originDetail: null,
  previousRelease: 4,
  release: 5,
  pages: { compared: 3, worse: 0 },
  stillWorse: [],
  stillShown: [],
  databases: [
    {
      service: "db",
      engine: "mysql",
      databaseName: "shop",
      backupId: "b1",
      sizeBytes: 2048,
      skipped: null,
      restored: false,
      heldBackupIds: [],
    },
  ],
  scripts: [],
  canRevert: true,
  actorEmail: "ada@example.com",
  startedAt: "2026-01-02T10:00:00.000Z",
  finishedAt: "2026-01-02T10:02:05.000Z",
  simulated: false,
};

const wentBack: CheckedDeploy = {
  ...kept,
  id: "c2",
  status: "reverted",
  reason: "worse",
  tag: "2.5.0",
  image: "shop/web:2.5.0",
  release: 6,
  previousRelease: 5,
  pages: { compared: 3, worse: 1 },
  databases: kept.databases.map((database) => ({ ...database, restored: true })),
  canRevert: false,
};

const settled = (overrides: Partial<CheckedDeploysDocument> = {}): CheckedDeploysDocument => ({
  unavailable: null,
  address: "https://shop.example.test",
  paths: ["/", "/contact"],
  settings: { databases: null, fronts: [] },
  databases: [
    { service: "db", engine: "mysql", used: true, copied: true, stopped: false, sharedWith: [] },
    { service: "stats", engine: "postgres", used: false, copied: true, stopped: false, sharedWith: [] },
    { service: "cache", engine: "redis", used: true, copied: false, stopped: false, sharedWith: [] },
  ],
  sites: [{ service: "front", address: "https://front.example.test", running: true, used: false }],
  scripts: ["Update the database"],
  takesTag: true,
  items: [wentBack, kept],
  ...overrides,
});

const action = (overrides: Partial<ActionEntry> = {}): ActionEntry => ({
  id: "c3",
  type: "service.checked-deploy",
  title: "Deploy shop/web and check it",
  status: "queued",
  projectName: "shop",
  serviceName: "web",
  createdAt: "2026-01-03T00:00:00.000Z",
  startedAt: null,
  finishedAt: null,
  error: null,
  hasLog: true,
  actorEmail: "ada@example.com",
  origin: "session",
  originDetail: null,
  phase: null,
  ...overrides,
});

const routes = (extra: FakeRoute = {}, detail = service()): FakeRoute => ({
  "GET /projects": { projects: [{ name: "shop", createdAt: "2026-01-01T00:00:00.000Z", services: [] }] },
  [`GET ${SERVICE}`]: detail,
  [`GET ${SERVICE}/metrics`]: {
    cpuPercent: 0,
    memoryUsedBytes: 0,
    networkRxBytes: 0,
    networkTxBytes: 0,
    readAt: null,
  },
  [`GET ${SERVICE}/deployments`]: { items: [], nextCursor: null },
  [`GET ${SERVICE}/releases`]: { available: true, items: [], keep: 5 },
  [`GET ${PATH}`]: settled(),
  ...extra,
});

const section = () => screen.findByRole("region", { name: "Checked deployments" });
const dialog = () => screen.findByRole("dialog");

const fromTheMenu = async () => {
  fireEvent.pointerDown(await screen.findByRole("button", { name: "More actions" }), { button: 0 });
  fireEvent.click(await screen.findByRole("menuitem", { name: /Deploy and check/ }));
};

describe("the checked deployments of a service", () => {
  it("says how each one ended, and what runs since", async () => {
    installFakeServer(routes());
    renderApp(TAB);

    const [, back, stays] = within(await section()).getAllByRole("row");
    expect(back?.textContent).toContain("Went back");
    expect(back?.textContent).toContain(
      "1 page of 3 got worse. Version 5 runs again, with its databases as they were.",
    );
    expect(back?.textContent).toContain("1 of 3 worse");
    expect(back?.textContent).toContain("#6");
    expect(back?.querySelector('[data-state="degraded"]')).toBeTruthy();
    expect(within(back as HTMLElement).queryByRole("button", { name: "Undo" })).toBeNull();

    expect(stays?.textContent).toContain("Kept");
    expect(stays?.textContent).toContain("3 pages looked at before and after, and none got worse.");
    expect(stays?.textContent).toContain("3 hold");
    expect(within(stays as HTMLElement).getByRole("button", { name: "Undo" })).toBeTruthy();
  });

  it("says at once which pages are still not what they were, though the version from before is back", async () => {
    installFakeServer(
      routes({
        [`GET ${PATH}`]: settled({
          items: [{ ...wentBack, stillWorse: ["web /", "front /news"], stillShown: ["web /about"] }, kept],
        }),
      }),
    );
    renderApp(TAB);

    const [, back, stays] = within(await section()).getAllByRole("row");
    expect(back?.textContent).toMatch(/Still not as before.*web \/, front \/news/);
    expect(stays?.textContent).not.toContain("Still not as before");
    expect(back?.textContent).toMatch(/Still showing what the version that left showed: web \/about\./);
    expect(stays?.textContent).not.toContain("Still showing");
  });

  it.each([
    ["a person stopped", { status: "failed", reason: "cancelled" }, "Somebody cancelled it.", "stopped"],
    ["stopped by itself", { status: "failed", reason: "backup-failed" }, "could not be copied", "degraded"],
    ["nobody saw to its end", { status: "interrupted", reason: null }, "nobody checked", "unknown"],
    ["was cut on its way back", { status: "interrupted", reason: "worse" }, "Undo it again", "unknown"],
    ["needs a person", { status: "stuck", reason: "worse" }, "Look at the service.", "failed"],
  ] as const)("shows one that %s for what it is", async (_, overrides, words, state) => {
    installFakeServer(
      routes({ [`GET ${PATH}`]: settled({ items: [{ ...wentBack, ...overrides, canRevert: false }] }) }),
    );
    renderApp(TAB);

    const [, row] = within(await section()).getAllByRole("row");
    expect(row?.textContent).toContain(words);
    expect(row?.querySelector(`[data-state="${state}"]`)).toBeTruthy();
  });

  it("shows nothing for what can't be checked, for who may not deploy, and on an older server", async () => {
    for (const answer of [
      settled({ unavailable: "not_supported", items: [] }),
      withStatus(403, { error: { code: "forbidden", message: "No." } }),
      withStatus(404, { error: { code: "not_found", message: "Not found." } }),
    ]) {
      installFakeServer(routes({ [`GET ${PATH}`]: answer }));
      renderApp(TAB);
      expect(await screen.findByText("Nothing deployed yet")).toBeTruthy();
      expect(screen.queryByText("Checked deployments")).toBeNull();
      resetApp();
    }
  });

  it("says so when they can't be read, and reads them again when asked to", async () => {
    let broken = true;
    const failure = withStatus(500, { error: { code: "internal", message: "It broke." } });
    installFakeServer(routes({ [`GET ${PATH}`]: () => (broken ? failure : settled()) }));
    renderApp(TAB);

    const part = within(await section());
    expect(part.queryByRole("table")).toBeNull();
    broken = false;
    fireEvent.click(await part.findByRole("button", { name: "Try again" }));
    expect(await within(await section()).findByRole("table")).toBeTruthy();
  });

  it("does not call the new version a waiting change while it proves itself", async () => {
    const proving = { id: "c3", type: "service.checked-deploy" };
    const server = installFakeServer(
      routes(
        {
          [`GET ${SERVICE}/pending-changes`]: { items: [] },
          [`GET ${PATH}`]: settled({ unavailable: "stopped" }),
        },
        service({ pendingChanges: true, activeAction: proving }),
      ),
    );
    const app = renderApp(TAB);
    const ask = within(await section()).getByRole("button", { name: "Deploy and check" });
    expect(ask.getAttribute("aria-disabled")).toBe("true");
    expect(screen.queryByText("Changes waiting")).toBeNull();

    server.set({ [`GET ${SERVICE}`]: service({ pendingChanges: true }) });
    await app.queryClient.invalidateQueries();
    expect(await screen.findByText("Changes waiting")).toBeTruthy();
  });

  it("marks the version that did not stay, among those the service keeps", async () => {
    installFakeServer(
      routes({
        [`GET ${SERVICE}/releases`]: {
          available: true,
          keep: 5,
          items: [6, 5].map((number) => ({
            number,
            active: false,
            image: "shop/web:2.5.0",
            imageId: `sha256:${"a".repeat(64)}`,
            digest: null,
            sizeBytes: 1024,
            requestedRef: null,
            builtCommit: null,
            ociRevision: null,
            rollbackOf: null,
            actorEmail: null,
            actionId: `a${number}`,
            createdAt: "2026-01-01T00:00:00.000Z",
            refusal: null,
          })),
        },
      }),
    );
    renderApp(TAB);
    const mark = await screen.findByText("Undone");
    expect(mark.closest("tr")?.textContent).toContain("#6");
  });

  it("says in the history which attempts were checked, and which went back", async () => {
    const entry = (overrides: Partial<DeploymentEntry>): DeploymentEntry => ({
      ...action({ status: "succeeded" }),
      deployment: null,
      ...overrides,
    });
    const back = {
      requestedRef: null,
      builtCommit: null,
      ociRevision: null,
      image: "shop/web:2.4.0",
      imageId: null,
      digest: null,
      release: 7,
      rollbackOf: 5,
      answering: true,
      runningTasks: 1,
      desiredTasks: 1,
    };
    installFakeServer(
      routes({
        [`GET ${SERVICE}/deployments`]: {
          items: [
            entry({ id: "d3", type: "service.checked-revert", deployment: back }),
            entry({ id: "d2", status: "failed", deployment: back }),
            entry({ id: "d1" }),
          ],
          nextCursor: null,
        },
      }),
    );
    renderApp(TAB);

    expect(await screen.findByText("Undone · Back to #5")).toBeTruthy();
    expect(screen.getByText("Checked · Back to #5")).toBeTruthy();
    expect(screen.getByText("Checked")).toBeTruthy();
  });
});

describe("deploying with a check", () => {
  it("says what it looks at and after, and starts it from any tab", async () => {
    const server = installFakeServer(routes({ [`POST ${PATH}`]: withStatus(202, action()) }));
    const app = renderApp(`${PAGE}/environment`);
    await fromTheMenu();

    const box = within(await dialog());
    expect(await box.findByText("/contact")).toBeTruthy();
    expect(box.getByText("Update the database")).toBeTruthy();
    const databases = within(box.getByRole("region", { name: /^Databases copied/ }));
    expect(databases.getByText("db")).toBeTruthy();
    expect(databases.getByText("no copy possible, it stays as it is")).toBeTruthy();
    expect(databases.queryByText("stats")).toBeNull();
    expect(box.getByText(/^Files in volumes, e-mails already sent/)).toBeTruthy();

    fireEvent.click(box.getByRole("button", { name: "Deploy and check" }));
    await expectLocation(app, TAB);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(server.calls.filter(({ method }) => method !== "GET")).toEqual([
      { method: "POST", path: PATH, body: {} },
    ]);
  });

  it("keeps what was chosen, then deploys the tag that was asked for", async () => {
    const server = installFakeServer(
      routes({
        [`PUT ${PATH}/settings`]: (body: unknown) => body,
        [`POST ${PATH}`]: withStatus(202, action()),
      }),
    );
    renderApp(TAB);
    fireEvent.click(within(await section()).getByRole("button", { name: "Deploy and check" }));

    const box = within(await dialog());
    const tag = (await box.findByLabelText(/Version to deploy/)) as HTMLInputElement;
    expect(tag.placeholder).toBe("2.4.0");
    fireEvent.change(tag, { target: { value: "shop/web:2.5.0" } });
    fireEvent.click(box.getByRole("button", { name: "Deploy and check" }));
    expect(await box.findByText("Type a tag only, such as 2.4.1.")).toBeTruthy();
    expect(server.calls.some(({ method }) => method !== "GET")).toBe(false);

    fireEvent.change(tag, { target: { value: " 2.5.0 " } });
    fireEvent.click(box.getByRole("checkbox", { name: "front" }));
    fireEvent.click(box.getByRole("button", { name: "Choose" }));
    // What it is seen to use is where the choice starts from, and what has no copies can't be chosen.
    expect((box.getByRole("checkbox", { name: "db" }) as HTMLInputElement).checked).toBe(true);
    expect((box.getByRole("checkbox", { name: "cache" }) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(box.getByRole("checkbox", { name: "stats" }));
    fireEvent.click(box.getByRole("button", { name: "Deploy and check" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.calls.filter(({ method }) => method !== "GET")).toEqual([
      {
        method: "PUT",
        path: `${PATH}/settings`,
        body: { databases: ["db", "stats"], fronts: ["front"] },
      },
      { method: "POST", path: PATH, body: { tag: "2.5.0" } },
    ]);
  });

  it("names an image without what it is pinned to", async () => {
    installFakeServer(
      routes(
        {},
        service({
          source: {
            type: "image",
            image: `shop/web:2.4.0@sha256:${"3c".repeat(32)}`,
            username: null,
            hasPassword: false,
          },
        }),
      ),
    );
    renderApp(TAB);
    fireEvent.click(within(await section()).getByRole("button", { name: "Deploy and check" }));

    const box = within(await dialog());
    expect(await box.findByText(/^Empty deploys shop\/web:2\.4\.0 again\./)).toBeTruthy();
    expect((box.getByLabelText(/Version to deploy/) as HTMLInputElement).placeholder).toBe("2.4.0");
  });

  it("lists the versions of an image of this panel's registries, and deploys the one chosen", async () => {
    const image = "registry.example.com/team/site";
    const version = (tag: string, digit: string): TagToPull => ({
      tag,
      digest: `sha256:${digit.repeat(64)}`,
      bytes: 1024,
      pushedAt: "2026-01-01T00:00:00.000Z",
      platforms: ["linux/amd64"],
    });
    const versions: TagsToPull = {
      image,
      tags: [version("2.5.0", "a"), version("2.4.0", "b")],
      page: 1,
      found: 2,
      total: 2,
    };
    const offer: ImagesToPull = {
      images: [{ image, newestTag: "2.5.0", pushedAt: "2026-01-01T00:00:00.000Z" }],
      page: 1,
      found: 1,
      total: 1,
      partial: false,
      registries: [
        { address: "registry.example.com", state: "answering", project: "tools", service: "images" },
      ],
    };
    const server = installFakeServer(
      routes({
        [`GET ${SERVICE}`]: service({
          source: { type: "image", image: `${image}:2.4.0`, username: null, hasPassword: false },
        }),
        "GET /projects/shop/images-to-pull": offer,
        "GET /projects/shop/images-to-pull/tags": versions,
        [`POST ${PATH}`]: withStatus(202, action()),
      }),
    );
    renderApp(TAB);
    fireEvent.click(within(await section()).getByRole("button", { name: "Deploy and check" }));

    const box = within(await dialog());
    // What an empty field deploys again.
    expect(((await box.findByRole("radio", { name: "2.4.0" })) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(box.getByRole("radio", { name: "2.5.0" }));
    expect((box.getByLabelText(/Version to deploy/) as HTMLInputElement).value).toBe("2.5.0");
    expect((box.getByRole("radio", { name: "2.5.0" }) as HTMLInputElement).checked).toBe(true);

    fireEvent.click(box.getByRole("button", { name: "Deploy and check" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.calls.filter(({ method }) => method !== "GET")).toEqual([
      { method: "POST", path: PATH, body: { tag: "2.5.0" } },
    ]);
  });

  it("says which database is stopped, since nothing is copied from it", async () => {
    const [db, ...others] = settled().databases;
    const databases = [
      { ...(db as CheckedDeploysDocument["databases"][number]), stopped: true, sharedWith: [] },
      ...others,
    ];
    installFakeServer(routes({ [`GET ${PATH}`]: settled({ databases }) }));
    renderApp(TAB);
    fireEvent.click(within(await section()).getByRole("button", { name: "Deploy and check" }));

    const used = within(await dialog()).findAllByRole("listitem");
    expect((await used).map(({ textContent }) => textContent)).toEqual(
      expect.arrayContaining(["dbstopped, so nothing is copied from it", expect.stringMatching(/^cache/)]),
    );
  });

  it("says what else works with a database, and would stop for it to go back", async () => {
    const [db, ...others] = settled().databases;
    const shared = {
      ...(db as CheckedDeploysDocument["databases"][number]),
      sharedWith: ["worker", "cron"],
    };
    installFakeServer(routes({ [`GET ${PATH}`]: settled({ databases: [shared, ...others] }) }));
    renderApp(TAB);
    fireEvent.click(within(await section()).getByRole("button", { name: "Deploy and check" }));

    const box = within(await dialog());
    expect(await box.findByText("also used by worker, cron: stopped while it goes back")).toBeTruthy();
    expect(box.getByText(/only the databases this one names are copied/)).toBeTruthy();
    fireEvent.click(box.getByRole("button", { name: "Cancel" }));

    fireEvent.click(within(await section()).getByRole("button", { name: "Undo" }));
    expect((await dialog()).textContent).toContain(
      "What works with the same databases stops meanwhile, then starts again: worker, cron.",
    );
  });

  it("lets go of what the project no longer has", async () => {
    const server = installFakeServer(
      routes({
        [`GET ${PATH}`]: settled({ settings: { databases: ["db", "old"], fronts: ["gone"] } }),
        [`PUT ${PATH}/settings`]: (body: unknown) => body,
        [`POST ${PATH}`]: withStatus(202, action()),
      }),
    );
    renderApp(TAB);
    fireEvent.click(within(await section()).getByRole("button", { name: "Deploy and check" }));
    fireEvent.click(within(await dialog()).getByRole("button", { name: "Deploy and check" }));

    await waitFor(() =>
      expect(server.calls).toContainEqual({
        method: "PUT",
        path: `${PATH}/settings`,
        body: { databases: ["db"], fronts: [] },
      }),
    );
  });

  it("is judged by the project's other sites when the service has none, and by one at least", async () => {
    const server = installFakeServer(
      routes({
        [`GET ${PATH}`]: settled({
          address: null,
          paths: ["/"],
          sites: [
            { service: "front", address: "https://front.example.test", running: true, used: true },
            { service: "office", address: "https://office.example.test", running: true, used: false },
            { service: "old", address: "https://old.example.test", running: false, used: false },
            { service: "shop", address: "https://shop.example.test", running: true, used: true },
          ],
        }),
        [`PUT ${PATH}/settings`]: (body: unknown) => body,
        [`POST ${PATH}`]: withStatus(202, action()),
      }),
    );
    renderApp(TAB);
    fireEvent.click(within(await section()).getByRole("button", { name: "Deploy and check" }));

    const box = within(await dialog());
    const sites = within(await box.findByRole("region", { name: "Sites it is judged by" }));
    expect(
      sites.getByText(/^This service has no address of its own to open, so these sites say/),
    ).toBeTruthy();
    const checked = () =>
      sites
        .getAllByRole("checkbox")
        .filter((one) => (one as HTMLInputElement).checked)
        .map((one) => (one as HTMLInputElement).labels?.[0]?.textContent);
    expect(checked()).toEqual(["front", "shop"].map((name) => expect.stringContaining(name)));
    // It has no page of its own to show, nor to choose.
    expect(box.queryByRole("region", { name: "Pages looked at" })).toBeNull();
    expect(box.queryByRole("link", { name: "Choose the pages" })).toBeNull();

    fireEvent.click(sites.getByRole("checkbox", { name: "front" }));
    fireEvent.click(sites.getByRole("checkbox", { name: "shop" }));
    fireEvent.click(box.getByRole("button", { name: "Deploy and check" }));
    expect(await sites.findByText(/^Choose at least one site that is running/)).toBeTruthy();
    expect(server.calls.some(({ method }) => method !== "GET")).toBe(false);

    // One that is stopped has nothing to show: others would decide in its place, and nobody chose them.
    expect(sites.getByText("https://old.example.test · not running, so no page to look at")).toBeTruthy();
    fireEvent.click(sites.getByRole("checkbox", { name: "old" }));
    fireEvent.click(box.getByRole("button", { name: "Deploy and check" }));
    expect(await sites.findByText(/^Choose at least one site that is running/)).toBeTruthy();
    expect(server.calls.some(({ method }) => method !== "GET")).toBe(false);

    fireEvent.click(sites.getByRole("checkbox", { name: "old" }));
    fireEvent.click(sites.getByRole("checkbox", { name: "office" }));
    fireEvent.click(box.getByRole("button", { name: "Deploy and check" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.calls.filter(({ method }) => method !== "GET")).toEqual([
      { method: "PUT", path: `${PATH}/settings`, body: { databases: null, fronts: ["office"] } },
      { method: "POST", path: PATH, body: {} },
    ]);
  });

  describe("when nobody chose the sites it is judged by", () => {
    const [front] = settled().sites;
    const proposed = settled({ address: null, sites: front === undefined ? [] : [{ ...front, used: true }] });
    const open = async () => {
      const server = installFakeServer(
        routes({
          [`GET ${PATH}`]: proposed,
          [`PUT ${PATH}/settings`]: (body: unknown) => body,
          [`POST ${PATH}`]: withStatus(202, action()),
        }),
      );
      renderApp(TAB);
      fireEvent.click(within(await section()).getByRole("button", { name: "Deploy and check" }));
      const box = within(await dialog());
      await box.findByRole("region", { name: "Sites it is judged by" });
      return { server, box };
    };

    it("saves nothing when what it proposes is left as it is", async () => {
      const { server, box } = await open();
      fireEvent.click(box.getByRole("button", { name: "Deploy and check" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(server.calls.filter(({ method }) => method !== "GET")).toEqual([
        { method: "POST", path: PATH, body: {} },
      ]);
    });

    it("does not save them as chosen with the databases somebody changes", async () => {
      const { server, box } = await open();
      fireEvent.click(box.getByRole("button", { name: "Choose" }));
      fireEvent.click(box.getByRole("checkbox", { name: "stats" }));
      fireEvent.click(box.getByRole("button", { name: "Deploy and check" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(server.calls).toContainEqual({
        method: "PUT",
        path: `${PATH}/settings`,
        body: { databases: ["db", "stats"], fronts: [] },
      });
    });
  });

  it("does without what a server with an earlier version does not say", async () => {
    const { items, sites, ...rest } = settled({ settings: { databases: null, fronts: ["front"] } });
    const server = installFakeServer(
      routes({
        [`GET ${PATH}`]: {
          ...rest,
          items: items.map(({ stillWorse: _, ...item }) => item),
          sites: sites.map(({ service, address }) => ({ service, address })),
        },
        [`POST ${PATH}`]: withStatus(202, action()),
      }),
    );
    renderApp(TAB);
    expect(await within(await section()).findByText("Went back")).toBeTruthy();
    fireEvent.click(within(await section()).getByRole("button", { name: "Deploy and check" }));
    const box = within(await dialog());
    const known = (await box.findByRole("checkbox", { name: "front" })) as HTMLInputElement;
    expect(known.checked).toBe(true);
    expect(box.getByText("https://front.example.test")).toBeTruthy();
    fireEvent.click(box.getByRole("button", { name: "Deploy and check" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.calls.filter(({ method }) => method !== "GET")).toEqual([
      { method: "POST", path: PATH, body: {} },
    ]);
  });

  it("says why it can't, and why the panel refused", async () => {
    installFakeServer(routes({ [`GET ${PATH}`]: settled({ unavailable: "no_domain", items: [] }) }));
    renderApp(PAGE);
    await fromTheMenu();
    const box = within(await dialog());
    expect(await box.findByText(/has a domain on this server, so there is no page to look at/)).toBeTruthy();
    expect(box.getByRole("button", { name: "Deploy and check" }).getAttribute("aria-disabled")).toBe("true");
    resetApp();

    installFakeServer(
      routes({
        [`POST ${PATH}`]: withStatus(409, {
          error: {
            code: "checked_deploy_running",
            message: "This service is already being deployed with a check. Wait for its end, or cancel it.",
          },
        }),
      }),
    );
    renderApp(TAB);
    fireEvent.click(within(await section()).getByRole("button", { name: "Deploy and check" }));
    const again = within(await dialog());
    await again.findByText("/contact");
    fireEvent.click(again.getByRole("button", { name: "Deploy and check" }));
    expect((await again.findByRole("alert")).textContent).toContain("already being deployed with a check");
  });

  it("tells how it ended in the interface's words, not in the panel's", async () => {
    const server = installFakeServer(
      routes({ [`GET ${PATH}`]: settled({ items: [] }), [`POST ${PATH}`]: withStatus(202, action()) }),
    );
    const app = renderApp(TAB);
    fireEvent.click(within(await section()).getByRole("button", { name: "Deploy and check" }));
    const box = within(await dialog());
    await box.findByText("/contact");
    fireEvent.click(box.getByRole("button", { name: "Deploy and check" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    app.emit(actionsTopic, action({ status: "running", phase: "check-before" }));
    expect(await screen.findByText("Checked deployment under way")).toBeTruthy();
    expect(screen.getAllByText("Looking at the pages before").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    // From here on it goes back to the end.
    app.emit(actionsTopic, action({ status: "running", phase: "undo" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull());

    server.set({ [`GET ${PATH}`]: settled({ items: [{ ...wentBack, id: "c3" }] }) });
    app.emit(actionsTopic, action({ status: "failed", error: "1 of 3 pages got worse: web /." }));
    expect(await screen.findByText("The new version did not stay")).toBeTruthy();
    expect(screen.queryByText("1 of 3 pages got worse: web /.")).toBeNull();
    await waitFor(() => expect(screen.queryByText("Checked deployment under way")).toBeNull());
  });

  it.each([
    ["nobody could check", null, "Nobody checked what runs now"],
    ["was cut on its way back", "worse", "The deployment could not be undone"],
  ] as const)("tells one that %s from one that did not stay", async (_, reason, title) => {
    const server = installFakeServer(
      routes({ [`GET ${PATH}`]: settled({ items: [] }), [`POST ${PATH}`]: withStatus(202, action()) }),
    );
    const app = renderApp(TAB);
    fireEvent.click(within(await section()).getByRole("button", { name: "Deploy and check" }));
    const box = within(await dialog());
    await box.findByText("/contact");
    fireEvent.click(box.getByRole("button", { name: "Deploy and check" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const items = [{ ...wentBack, id: "c3", status: "interrupted" as const, reason }];
    server.set({ [`GET ${PATH}`]: settled({ items }) });
    app.emit(actionsTopic, action({ status: "failed", error: "What runs now was not checked." }));
    expect(await screen.findByText(title)).toBeTruthy();
  });

  it("offers nothing to who can only look", async () => {
    installFakeServer(
      routes({
        "GET /auth/session": {
          status: "signed-in",
          user: {
            id: "u2",
            email: "vic@example.com",
            role: "member",
            twoFactorEnabled: false,
            hostAdmin: false,
          },
        },
        "GET /auth/identity": {
          user: { id: "u2", email: "vic@example.com", role: "member" },
          credential: { kind: "session" },
          projects: [{ name: "shop", role: "viewer" }],
          allProjects: null,
          operations: [],
        },
      }),
    );
    renderApp(PAGE);
    fireEvent.pointerDown(await screen.findByRole("button", { name: "More actions" }), { button: 0 });
    expect(await screen.findByRole("menuitem", { name: "Notes" })).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("menuitem", { name: /Deploy and check/ })).toBeNull());
  });
});

const problem = (overrides: Partial<PageProblem> = {}): PageProblem => ({
  level: "error",
  code: "http-status",
  detail: null,
  url: null,
  status: 500,
  count: 1,
  ...overrides,
});

const seen = (overrides: Partial<CheckedPageView> = {}): CheckedPageView => ({
  status: "passed",
  httpStatus: 200,
  url: "https://shop.example.test/",
  title: "The shop",
  words: 400,
  fingerprint: null,
  durationMs: 300,
  picture: "before-1.jpg",
  problems: [],
  ...overrides,
});

const opened = (overrides: Partial<CheckedPage> = {}): CheckedPage => ({
  service: "web",
  path: "/",
  device: "desktop",
  before: seen(),
  after: seen({ picture: "after-1.jpg" }),
  worse: [],
  ...overrides,
});

const detail = (overrides: Partial<CheckedDeployDetail> = {}): CheckedDeployDetail => ({
  ...wentBack,
  views: [
    opened({
      service: "front",
      path: "/news",
      worse: ["broken"],
      after: seen({ status: "failed", httpStatus: 500, picture: "after-3.jpg", problems: [problem()] }),
    }),
    opened({ service: "front", path: "/news", device: "phone" }),
    opened(),
    opened({ device: "phone", after: null }),
  ],
  notes: [],
  ...overrides,
});

const PICTURE = () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } });

const pictures = (id: string): FakeRoute =>
  Object.fromEntries(
    ["before-1.jpg", "after-1.jpg", "after-3.jpg"].map((file) => [
      `GET ${PATH}/${id}/files/${file}`,
      PICTURE,
    ]),
  );

describe("one checked deployment", () => {
  const open = async (shown: CheckedDeployDetail) => {
    const server = installFakeServer(
      routes({
        [`GET ${PATH}`]: settled({ items: [shown] }),
        [`GET ${PATH}/${shown.id}`]: shown,
        ...pictures(shown.id),
      }),
    );
    const app = renderApp(TAB);
    fireEvent.click(within(await section()).getByRole("button", { name: "See the pages" }));
    return { server, app, box: within(await dialog()) };
  };

  it("shows each page before and after, and what makes it worse", async () => {
    const { box } = await open(detail());

    const pages = within(await box.findByRole("region", { name: "Pages, before and after" }));
    const [news, home] = pages.getAllByRole("heading", { level: 4 });
    expect(news?.textContent).toBe("front /news");
    expect(home?.textContent).toBe("/");
    expect(await pages.findByRole("button", { name: "Enlarge: /news on a computer, before" })).toBeTruthy();
    expect(await pages.findByRole("button", { name: "Enlarge: /news on a computer, after" })).toBeTruthy();

    const changes = pages.getByRole("list", { name: "What /news did not have before" });
    expect(changes.textContent).toContain("An error where there was none");
    expect(changes.textContent).toContain("on a computer only");
    expect(changes.textContent).toContain("500");
    expect(pages.queryByRole("list", { name: "What / did not have before" })).toBeNull();
    expect(box.getByText("put back as it was", { exact: false })).toBeTruthy();
  });

  it("leads to the build it put in place, with its commit, who asked and the key of the request", async () => {
    const commit = "0123456789abcdef0123456789abcdef01234567";
    const { box } = await open(
      detail({
        made: { image: "app", build: 12, commit },
        requestKey: "ticket-12/deploy",
        originDetail: "courier",
        actorEmail: null,
      }),
    );
    const link = await box.findByRole("link", { name: "Build #12 of app" });
    expect(link.getAttribute("href")).toBe("/images/shop/app/builds/12");
    expect(box.getByText(commit)).toBeTruthy();
    expect(box.getByText("ticket-12/deploy")).toBeTruthy();
    expect(box.getByText("The API key courier")).toBeTruthy();
    expect(box.queryByText("Automatic")).toBeNull();
  });

  it("says where a page leads now, how much it lost, and leaves out what was already wrong", async () => {
    const old = problem({
      code: "broken-image",
      level: "warning",
      url: "https://shop.example.test/logo.png",
    });
    const { box } = await open(
      detail({
        views: [
          opened({
            worse: ["moved", "emptied"],
            before: seen({ problems: [old] }),
            after: seen({ url: "https://shop.example.test/install", words: 12, problems: [old] }),
          }),
        ],
      }),
    );

    const changes = await box.findByRole("list", { name: "What / did not have before" });
    expect(changes.textContent).toContain("It now leads to https://shop.example.test/install");
    expect(changes.textContent).toContain("400 words before, 12 now");
    expect(changes.textContent).not.toContain("logo.png");
  });

  it("shows what a page asks its site for and no longer gets", async () => {
    const failing = problem({
      code: "request-status",
      level: "warning",
      status: 502,
      url: "https://shop.example.test/api/cart",
    });
    const { box } = await open(
      detail({ views: [opened({ worse: ["failing-requests"], after: seen({ problems: [failing] }) })] }),
    );
    const changes = await box.findByRole("list", { name: "What / did not have before" });
    expect(changes.textContent).toContain("What it asks its own site for now fails");
    expect(changes.textContent).toContain("https://shop.example.test/api/cart");
  });

  it("shows what a script said, and what still does not hold once back", async () => {
    const { box } = await open(
      detail({
        reason: "script-failed",
        detail: "SQLSTATE[42S01]: Base table already exists",
        scripts: [
          { name: "Update the database", runId: "r1", status: "failed", exitCode: 1, during: "deploy" },
          { name: "Update the database", runId: "r2", status: "succeeded", exitCode: 0, during: "undo" },
        ],
        stillWorse: ["web /contact"],
        stillShown: ["web /about"],
      }),
    );

    expect(await box.findByText("SQLSTATE[42S01]: Base table already exists")).toBeTruthy();
    expect(box.getByText(/A script that follows the deployments failed\./)).toBeTruthy();
    expect(box.getByText(/Still not as before.*web \/contact/)).toBeTruthy();
    expect(box.getByText(/Still showing.*web \/about\. .* add a script/)).toBeTruthy();
    const scripts = within(box.getByRole("region", { name: "Scripts" })).getAllByRole("listitem");
    expect(scripts.map(({ textContent }) => textContent)).toEqual([
      expect.stringContaining("failed (1)"),
      expect.stringContaining("succeeded · after the way back"),
    ]);
  });

  const LACKS = /No script followed it\. .* on the Scripts tab\./;
  const updated = {
    name: "Update the database",
    runId: "r1",
    status: "succeeded" as const,
    exitCode: 0,
    during: "deploy" as const,
  };

  it("says that a script may be all it lacked, on a service with a database", async () => {
    const { box } = await open(detail({ reason: "worse", scripts: [] }));
    expect(await box.findByText(LACKS)).toBeTruthy();
  });

  it.each([
    ["a script followed it", { scripts: [updated] }],
    ["there is no database to update", { databases: [] }],
    ["it is something else that failed", { reason: "script-failed" as const }],
    ["somebody asked for it", { reason: "asked" as const }],
  ])("says nothing of the kind when %s", async (_, overrides) => {
    const { box } = await open(detail({ reason: "worse", scripts: [], ...overrides }));
    expect(await box.findByRole("region", { name: "Scripts" })).toBeTruthy();
    expect(box.queryByText(LACKS)).toBeNull();
  });
});

describe("undoing a deployment that was kept", () => {
  it("says what is lost, asks for the service's name, and says when it is done", async () => {
    const back = action({ id: "u1", type: "service.checked-revert", title: "Undo the last deployment" });
    const server = installFakeServer(routes({ [`POST ${PATH}/c1/revert`]: withStatus(202, back) }));
    const app = renderApp(TAB);
    fireEvent.click(within(await section()).getByRole("button", { name: "Undo" }));

    const box = within(await dialog());
    expect(box.getByText(/then version 4 runs again/)).toBeTruthy();
    expect(box.getByText("Put back as they were right before it: db.")).toBeTruthy();
    expect(box.getByText(/A safety backup of it is taken first/)).toBeTruthy();
    const confirm = box.getByRole("button", { name: "Undo it" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(box.getByRole("textbox"), { target: { value: "web" } });
    fireEvent.click(confirm);

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.calls).toContainEqual({
      method: "POST",
      path: `${PATH}/c1/revert`,
      body: { confirm: "web" },
    });
    app.emit(actionsTopic, { ...back, status: "running", phase: "undo" });
    expect(await screen.findByText("Undoing the last deployment")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    app.emit(actionsTopic, { ...back, status: "succeeded" });
    expect(await screen.findByText("The deployment is undone")).toBeTruthy();
  });

  it("can be asked for from its pages", async () => {
    const shown = detail({ ...kept, views: [opened()] });
    installFakeServer(
      routes({
        [`GET ${PATH}`]: settled({ items: [kept] }),
        [`GET ${PATH}/c1`]: shown,
        ...pictures("c1"),
      }),
    );
    renderApp(TAB);
    fireEvent.click(within(await section()).getByRole("button", { name: "See the pages" }));
    fireEvent.click(await within(await dialog()).findByRole("button", { name: "Undo" }));
    expect(await screen.findByText("Undo this deployment?")).toBeTruthy();
  });
});
