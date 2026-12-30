// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type {
  DomainEntry,
  ImageUsers,
  RegistryAccess,
  RegistryImage,
  RegistryImageDetail,
  RegistryImagePage,
  RegistryOverview,
  RegistryTag,
  ServiceDetail,
} from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  expectLocation,
  type FakeRoute,
  installFakeServer,
  renderApp,
  resetApp,
  SIGNED_IN,
  withStatus,
} from "../../testing/appHarness";
import { accessesQuery } from "./api";
import { dayOf } from "./dates";

afterEach(resetApp);

const SERVICE = "/projects/shop/services/images";
const REGISTRY = `${SERVICE}/registry`;
const PAGE = "/projects/shop/registry/images";
const ADDRESS = "registry.example.com";
const LONG_AGO = "2026-01-01T00:00:00.000Z";
const MB = 1024 * 1024;

const detail = (overrides: Partial<ServiceDetail> = {}): ServiceDetail => ({
  projectName: "shop",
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
  ...overrides,
});

const overview = (overrides: Partial<RegistryOverview> = {}): RegistryOverview => ({
  state: "answering",
  settings: "applied",
  address: ADDRESS,
  otherAddresses: [],
  https: true,
  images: 2,
  lastPushedAt: LONG_AGO,
  usedBytes: 120 * MB,
  freeBytes: 900 * MB,
  disk: "server",
  accesses: { total: 2, ended: 0 },
  copyOf: null,
  ...overrides,
});

const image = (name: string, overrides: Partial<RegistryImage> = {}): RegistryImage => ({
  name,
  tags: 3,
  newestTag: "1.2.0",
  bytes: 64 * MB,
  pushedAt: LONG_AGO,
  downloads: 12,
  ...overrides,
});

const page = (images: RegistryImage[], overrides: Partial<RegistryImagePage> = {}): RegistryImagePage => ({
  images,
  page: 1,
  found: images.length,
  total: images.length,
  partial: false,
  ...overrides,
});

const digestOf = (letter: string): string => `sha256:${letter.repeat(64)}`;

const tag = (name: string, overrides: Partial<RegistryTag> = {}): RegistryTag => ({
  tag: name,
  digest: digestOf("a"),
  bytes: 64 * MB,
  pushedAt: LONG_AGO,
  builtAt: null,
  downloads: 5,
  platforms: ["linux/amd64"],
  ...overrides,
});

const twoTags: RegistryImageDetail = {
  name: "team/site",
  tags: [tag("1.2.0"), tag("1.1.0", { digest: digestOf("b") })],
  total: 2,
};

const users = (overrides: Partial<ImageUsers> = {}): ImageUsers => ({
  users: [],
  hidden: 0,
  missing: [],
  unasked: false,
  ...overrides,
});

const used = (serviceName: string, overrides: Partial<ImageUsers["users"][number]> = {}) => ({
  projectName: "shop",
  serviceName,
  tag: null,
  kept: false,
  digest: null,
  node: null,
  ...overrides,
});

const access = (overrides: Partial<RegistryAccess> = {}): RegistryAccess => ({
  id: "x1",
  name: "shop-server",
  images: ["team/*"],
  level: "pull",
  createdAt: LONG_AGO,
  createdBy: "ada@example.com",
  passwordSince: LONG_AGO,
  expiresAt: null,
  ended: false,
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
  internalUrl: "http://shop_images:5000/",
};

const base = (extra: FakeRoute = {}): FakeRoute => ({
  "GET /projects": { projects: [{ name: "shop", createdAt: LONG_AGO, services: [] }] },
  [`GET ${SERVICE}`]: detail(),
  [`GET ${SERVICE}/metrics`]: {
    cpuPercent: 0.4,
    memoryUsedBytes: 64 * MB,
    networkRxBytes: 1024,
    networkTxBytes: 2048,
    readAt: LONG_AGO,
  },
  [`GET ${REGISTRY}`]: overview(),
  [`GET ${REGISTRY}/images`]: page([image("team/site"), image("team/worker")]),
  [`GET ${REGISTRY}/image`]: twoTags,
  [`GET ${REGISTRY}/accesses`]: { accesses: [access()] },
  [`GET ${SERVICE}/domains`]: { domains: [domain] },
  "GET /image-users": users(),
  ...extra,
});

const memberAs = (role: string): FakeRoute => ({
  "GET /auth/session": { ...SIGNED_IN, user: { ...SIGNED_IN.user, role: "member", hostAdmin: false } },
  "GET /auth/identity": {
    user: { id: "u1", email: "member@example.com", role: "member" },
    credential: { kind: "session" },
    projects: [{ name: "shop", role }],
    allProjects: null,
    operations: [],
  },
});

const refusal = (status: number, code: string) => withStatus(status, { error: { code, message: "No." } });
const button = (name: string | RegExp) => screen.findByRole("button", { name });
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });

const openMenu = async (name: string, entry: string) => {
  fireEvent.pointerDown(await button(name), { button: 0 });
  fireEvent.click(await screen.findByRole("menuitem", { name: entry }));
};

describe("adding a registry", () => {
  it("asks for its name, says it starts closed and is not backed up, and goes to its page", async () => {
    const server = installFakeServer(base({ "POST /projects/shop/registries": withStatus(201, detail()) }));
    const app = renderApp("/projects/shop/create");

    fireEvent.click(await screen.findByText("Image registry"));
    const dialog = within(await screen.findByRole("dialog", { name: "Add an image registry" }));
    expect(dialog.getByText(/It starts closed to everyone/)).toBeTruthy();
    expect(dialog.getByText(/not in the server's backup/)).toBeTruthy();

    fireEvent.click(dialog.getByRole("button", { name: "Add registry" }));
    await dialog.findByText("Give the service a name.");
    expect(server.calls.filter((call) => call.method === "POST")).toEqual([]);

    type(dialog.getByLabelText(/Service name/), "images");
    fireEvent.click(dialog.getByRole("button", { name: "Add registry" }));

    await expectLocation(app, PAGE);
    expect(server.calls.find((call) => call.method === "POST")?.body).toEqual({ name: "images" });
  });
});

describe("the page of a registry", () => {
  it("has the tabs a registry can use, and none that the server would refuse", async () => {
    installFakeServer(base());
    renderApp(PAGE);

    const tabs = within(await screen.findByRole("navigation", { name: "Registry sections" }));
    expect(tabs.getAllByRole("link").map((link) => link.textContent)).toEqual([
      "Overview",
      "Images",
      "Accesses",
      "Copies",
      "Deployments",
      "Resources",
      "Domains",
      "Vulnerabilities",
    ]);
  });

  it("is where the address of an App leads for a registry", async () => {
    installFakeServer(base());
    const app = renderApp("/projects/shop/app/images/domains");
    await expectLocation(app, PAGE);
  });

  it("is not there for a service of another type", async () => {
    installFakeServer(base({ [`GET ${SERVICE}`]: detail({ type: "postgres" }) }));
    renderApp(PAGE);
    expect(await screen.findByText("There is nothing at this address")).toBeTruthy();
  });

  it("says where it answers, what it holds, what is left, and how to use it", async () => {
    installFakeServer(base({ [`GET ${REGISTRY}`]: overview({ otherAddresses: ["images.example.com"] }) }));
    renderApp(PAGE);

    expect(await screen.findByText(ADDRESS)).toBeTruthy();
    expect(screen.getByText("images.example.com")).toBeTruthy();
    expect(screen.getByRole("link", { name: "2 images" }).getAttribute("href")).toBe(`${PAGE}/images`);
    expect(screen.getByRole("link", { name: "2 accesses" }).getAttribute("href")).toBe(`${PAGE}/accesses`);
    expect(screen.getByText("120 MB used, 900 MB free")).toBeTruthy();
    expect(screen.getByText("Without its images")).toBeTruthy();
    expect(screen.getByText(`docker login ${ADDRESS} -u build`)).toBeTruthy();
    expect(screen.getByText(`docker push ${ADDRESS}/team/site:1.2.0`)).toBeTruthy();
    expect(screen.getByText(`docker pull ${ADDRESS}/team/site:1.2.0`)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says that it is closed while nobody has an access", async () => {
    installFakeServer(
      base({ [`GET ${REGISTRY}`]: overview({ images: 0, accesses: { total: 0, ended: 0 } }) }),
    );
    renderApp(PAGE);

    expect(await screen.findByRole("link", { name: "None: closed to the outside" })).toBeTruthy();
    expect(screen.getByText(/Nobody can sign in to it yet/)).toBeTruthy();
  });

  it("says that its images are on a disk of their own", async () => {
    installFakeServer(base({ [`GET ${REGISTRY}`]: overview({ disk: "own" }) }));
    renderApp(PAGE);
    expect(await screen.findByText("Its own disk")).toBeTruthy();
  });

  it.each([
    [
      "the folder of its images is gone",
      { disk: "missing", state: "stopped" },
      "The folder of its images is not there",
    ],
    ["it does not answer", { state: "unreachable", images: null }, "The registry doesn't answer"],
    ["it has not taken the last change in", { settings: "pending" }, "The last change isn't applied yet"],
    ["it has no address", { address: null, https: false }, "It has no address yet"],
    ["its address is not in HTTPS", { https: false }, "Its address is not in HTTPS"],
  ] as Array<[string, Partial<RegistryOverview>, string]>)("says when %s", async (_, overrides, title) => {
    installFakeServer(base({ [`GET ${REGISTRY}`]: overview(overrides) }));
    renderApp(PAGE);
    expect(await screen.findByText(title)).toBeTruthy();
  });

  it("gives no command to copy before it has an address", async () => {
    installFakeServer(base({ [`GET ${REGISTRY}`]: overview({ address: null, https: false }) }));
    renderApp(PAGE);

    const domains = await screen.findByRole("link", { name: "Open its domains" });
    expect(domains.getAttribute("href")).toBe(`${PAGE}/domains`);
    expect(screen.queryByText(/docker login/)).toBeNull();
  });

  it("is destroyed only once its name is typed, and says that its images stay", async () => {
    const server = installFakeServer(
      base({ [`DELETE ${SERVICE}`]: withStatus(202, { id: "a1", type: "service.destroy" }) }),
    );
    renderApp(PAGE);

    await openMenu("More actions", "Destroy registry");
    const dialog = within(await screen.findByRole("dialog", { name: "Destroy this registry?" }));
    expect(dialog.getByText(/Its images, in their volume/)).toBeTruthy();
    const confirm = dialog.getByRole("button", { name: "Destroy registry" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);

    type(dialog.getByRole("textbox"), "images");
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(server.calls.find((call) => call.method === "DELETE")?.body).toEqual({ confirm: "images" }),
    );
  });
});

describe("the images of a registry", () => {
  /** What the list was asked for, one search string per request. */
  const listing = (answer: (query: URLSearchParams) => unknown) => {
    const asked: string[] = [];
    const route = (_: unknown, url: URL) => {
      asked.push(url.searchParams.toString());
      return answer(url.searchParams);
    };
    return { asked, routes: { [`GET ${REGISTRY}/images`]: route } };
  };

  it("lists them, and opens one at an address of its own", async () => {
    installFakeServer(base());
    const app = renderApp(`${PAGE}/images`);

    const row = within((await screen.findByRole("link", { name: "team/site" })).closest("tr") as HTMLElement);
    expect(row.getByText("64 MB")).toBeTruthy();
    expect(row.getByText("1.2.0")).toBeTruthy();
    expect(row.getByText("12")).toBeTruthy();
    expect(screen.getByText("2 images")).toBeTruthy();

    fireEvent.click(screen.getByRole("link", { name: "team/site" }));
    await waitFor(() => expect(app.router.state.location.search).toEqual({ image: "team/site" }));
    expect(await screen.findByRole("heading", { name: "team/site" })).toBeTruthy();
  });

  it("searches once the typing pauses, and keeps the search in the address", async () => {
    const { asked, routes } = listing((query) =>
      query.get("search") === "work"
        ? page([image("team/worker")], { total: 2 })
        : page([image("team/site"), image("team/worker")]),
    );
    installFakeServer(base(routes));
    const app = renderApp(`${PAGE}/images`);

    const field = await screen.findByRole("searchbox", { name: "Search images" });
    type(field, "wo");
    type(field, "work");

    expect(await screen.findByText("1 of 2")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "team/site" })).toBeNull();
    expect(app.router.state.location.search).toEqual({ search: "work" });
    expect(asked).toEqual(["search=&sort=pushed&page=1", "search=work&sort=pushed&page=1"]);
  });

  it("starts from the search, the sort and the page of its address", async () => {
    const { asked, routes } = listing(() => page([image("team/site")], { page: 2, found: 51, total: 60 }));
    installFakeServer(base(routes));
    renderApp(`${PAGE}/images?search=team&sort=size&page=2`);

    expect(await screen.findByText("51 to 51 of 51")).toBeTruthy();
    expect(asked).toEqual(["search=team&sort=size&page=2"]);
  });

  it("turns the pages of a long list", async () => {
    const { asked, routes } = listing((query) =>
      page([image(`team/page-${query.get("page")}`)], {
        page: Number(query.get("page")),
        found: 88,
        total: 88,
      }),
    );
    installFakeServer(base(routes));
    renderApp(`${PAGE}/images`);

    expect(await screen.findByText("1 to 50 of 88")).toBeTruthy();
    expect(((await button("Previous")) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(await button("Next"));

    expect(await screen.findByText("51 to 88 of 88")).toBeTruthy();
    expect(screen.getByRole("link", { name: "team/page-2" })).toBeTruthy();
    expect(((await button("Next")) as HTMLButtonElement).disabled).toBe(true);
    expect(asked.at(-1)).toBe("search=&sort=pushed&page=2");
  });

  it("says when a search finds nothing, and shows them all again", async () => {
    const { routes } = listing((query) =>
      query.get("search") === "" ? page([image("team/site")]) : page([], { total: 1 }),
    );
    installFakeServer(base(routes));
    renderApp(`${PAGE}/images?search=nothing`);

    expect(await screen.findByText("No image has “nothing” in its name.")).toBeTruthy();
    fireEvent.click(await button("Show all images"));
    expect(await screen.findByRole("link", { name: "team/site" })).toBeTruthy();
  });

  it("leads back from a page that has nothing left on it", async () => {
    const { routes } = listing((query) =>
      query.get("page") === "1"
        ? page([image("team/site")])
        : page([], { page: Number(query.get("page")), found: 1, total: 1 }),
    );
    installFakeServer(base(routes));
    renderApp(`${PAGE}/images?page=4`);

    expect(await screen.findByText("There is nothing on this page any more.")).toBeTruthy();
    fireEvent.click(await button("Show all images"));
    expect(await screen.findByRole("link", { name: "team/site" })).toBeTruthy();
  });

  it("says when there are more than it reads", async () => {
    installFakeServer(
      base({ [`GET ${REGISTRY}/images`]: page([image("team/site")], { total: 2000, partial: true }) }),
    );
    renderApp(`${PAGE}/images`);
    expect(await screen.findByText(/holds more images than this page reads/)).toBeTruthy();
  });

  it("says how to send the first one, and that an access comes first", async () => {
    installFakeServer(
      base({
        [`GET ${REGISTRY}`]: overview({ images: 0, accesses: { total: 0, ended: 0 } }),
        [`GET ${REGISTRY}/images`]: page([]),
      }),
    );
    renderApp(`${PAGE}/images`);

    expect(await screen.findByText("No image yet")).toBeTruthy();
    expect((await screen.findByRole("link", { name: "Give an access" })).getAttribute("href")).toBe(
      `${PAGE}/accesses`,
    );
    expect(screen.getByText(`docker push ${ADDRESS}/team/site:1.2.0`)).toBeTruthy();
  });

  it("asks nothing of a registry that is stopped", async () => {
    installFakeServer(
      base({
        [`GET ${SERVICE}`]: detail({ status: "stopped", stopped: true }),
        [`GET ${REGISTRY}/images`]: refusal(503, "registry_unreachable"),
      }),
    );
    renderApp(`${PAGE}/images`);
    expect(await screen.findByText("The registry is stopped")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("waits for one that is starting, and says when one that runs does not answer", async () => {
    const server = installFakeServer(
      base({
        [`GET ${SERVICE}`]: detail({ status: "starting" }),
        [`GET ${REGISTRY}/images`]: refusal(503, "registry_unreachable"),
      }),
    );
    const app = renderApp(`${PAGE}/images`);
    expect(await screen.findByText("The registry is starting")).toBeTruthy();

    server.set({ [`GET ${SERVICE}`]: detail() });
    await app.queryClient.invalidateQueries();
    expect(await screen.findByText(/did not answer|doesn't answer/)).toBeTruthy();
    expect(await button("Try again")).toBeTruthy();
  });
});

describe("one image", () => {
  const at = `${PAGE}/images?image=team%2Fsite`;

  it("lists its tags, and who uses each as far as the panel knows", async () => {
    const asked: Array<string | null> = [];
    installFakeServer(
      base({
        [`GET ${REGISTRY}`]: overview({ otherAddresses: ["images.example.com"] }),
        "GET /image-users": (_: unknown, url: URL) => {
          asked.push(url.searchParams.get("image"));
          return users({
            users: [used("web", { tag: "1.2.0" }), used("worker", { digest: digestOf("b"), node: "north" })],
            hidden: 1,
            missing: ["south"],
          });
        },
      }),
    );
    renderApp(at);

    const row = async (name: string) =>
      within((await screen.findByRole("button", { name: `Delete ${name}` })).closest("tr") as HTMLElement);
    expect(await (await row("1.2.0")).findByText("Used by 1 service")).toBeTruthy();
    expect((await row("1.1.0")).getByText("Used by 1 service")).toBeTruthy();
    expect((await row("1.1.0")).getByText("b".repeat(12))).toBeTruthy();

    expect(screen.getByRole("link", { name: "shop/web" })).toBeTruthy();
    expect(screen.getByText("on north")).toBeTruthy();
    expect(screen.getByText(/1 more service uses it/)).toBeTruthy();
    expect(screen.getByText(/south didn't answer/)).toBeTruthy();
    expect(screen.getByText("Servers outside this panel are not known here.")).toBeTruthy();
    expect(screen.queryByText("not in the registry any more")).toBeNull();
    expect(asked).toEqual([`${ADDRESS}/team/site,images.example.com/team/site`]);
  });

  it("says when a service still names a tag that is gone", async () => {
    installFakeServer(base({ "GET /image-users": users({ users: [used("web", { tag: "0.9.0" })] }) }));
    renderApp(at);
    expect(await screen.findByText("not in the registry any more")).toBeTruthy();
  });

  it("tells a version that is only kept to go back to from one in use, on one line a service", async () => {
    installFakeServer(
      base({
        "GET /image-users": users({
          users: [
            used("web", { tag: "1.2.0" }),
            used("web", { tag: "1.1.0", kept: true }),
            used("web", { tag: "0.9.0", kept: true }),
          ],
        }),
      }),
    );
    renderApp(at);

    expect(await screen.findByText("Kept by 1 service")).toBeTruthy();
    expect(screen.getByText("Used by 1 service")).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "shop/web" })).toHaveLength(1);
    expect(screen.getByText("keeps 1.1.0, 0.9.0 to go back to")).toBeTruthy();
    // It runs something else: nothing is missing yet.
    expect(screen.queryByText("not in the registry any more")).toBeNull();

    fireEvent.click(await button("Delete 1.1.0"));
    const dialog = within(await screen.findByRole("dialog", { name: "Delete this tag?" }));
    expect(dialog.getByText("1 service keeps it to go back to")).toBeTruthy();
  });

  it("does not call a tag gone when it lists only some of them", async () => {
    installFakeServer(
      base({
        [`GET ${REGISTRY}/image`]: { ...twoTags, total: 700 },
        "GET /image-users": users({ users: [used("web", { tag: "0.9.0" })] }),
      }),
    );
    renderApp(at);

    expect(await screen.findByRole("link", { name: "shop/web" })).toBeTruthy();
    expect(screen.getByText("2 of 700 tags are listed.")).toBeTruthy();
    expect(screen.queryByText("not in the registry any more")).toBeNull();
  });

  it("deletes a tag once it is typed, after saying who uses it", async () => {
    const server = installFakeServer(
      base({
        "GET /image-users": users({ users: [used("web", { tag: "1.2.0" })] }),
        [`DELETE ${REGISTRY}/tags`]: { image: "team/site", tag: "1.2.0" },
      }),
    );
    renderApp(at);

    await screen.findByText("Used by 1 service");
    fireEvent.click(await button("Delete 1.2.0"));
    const dialog = within(await screen.findByRole("dialog", { name: "Delete this tag?" }));
    expect(dialog.getByText("1 service uses it")).toBeTruthy();
    expect(dialog.getByText("shop/web")).toBeTruthy();
    expect(dialog.getByText(/Servers outside this panel may use it too/)).toBeTruthy();
    const confirm = dialog.getByRole("button", { name: "Delete tag" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);

    type(dialog.getByRole("textbox"), "1.2.0");
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(server.calls.find((call) => call.method === "DELETE")?.body).toEqual({
        image: "team/site",
        tag: "1.2.0",
        confirm: "1.2.0",
      }),
    );
    expect(await screen.findByText("1.2.0 is deleted")).toBeTruthy();
  });

  it("says that it could not ask everyone before a tag is deleted", async () => {
    installFakeServer(base({ "GET /image-users": users({ missing: ["south"] }) }));
    renderApp(at);

    await screen.findByText(/south didn't answer/);
    fireEvent.click(await button("Delete 1.1.0"));
    const dialog = within(await screen.findByRole("dialog", { name: "Delete this tag?" }));
    expect(dialog.getByText(/couldn't ask every server who uses it/)).toBeTruthy();
  });

  it("lets a viewer look and not delete", async () => {
    installFakeServer(base(memberAs("viewer")));
    renderApp(at);

    const remove = await button("Delete 1.2.0");
    await waitFor(() => expect(remove.getAttribute("aria-disabled")).toBe("true"));
    fireEvent.click(remove);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("says when the image is not there any more, and leads back to the list", async () => {
    installFakeServer(base({ [`GET ${REGISTRY}/image`]: refusal(404, "not_found") }));
    const app = renderApp(`${at}&search=team`);

    expect(await screen.findByText("This image is not here any more")).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "All images" }));
    await waitFor(() => expect(app.router.state.location.search).toEqual({ search: "team" }));
  });
});

describe("the accesses of a registry", () => {
  const accesses = `${PAGE}/accesses`;
  const list = (...entries: RegistryAccess[]): FakeRoute => ({
    [`GET ${REGISTRY}/accesses`]: { accesses: entries },
  });

  it("says what each opens and until when", async () => {
    installFakeServer(
      base(
        list(
          access({ id: "x1", name: "build", images: ["*"], level: "push" }),
          access({ id: "x2", name: "old-server", expiresAt: "2026-02-01T12:00:00.000Z", ended: true }),
        ),
      ),
    );
    renderApp(accesses);

    const row = async (name: string) =>
      within(
        (await screen.findByRole("button", { name: `Actions for ${name}` })).closest("tr") as HTMLElement,
      );
    const open = await row("build");
    expect(open.getAllByText("Every image")).not.toEqual([]);
    expect(open.getAllByText("Download and send")).not.toEqual([]);
    expect(open.getAllByText("No end")).not.toEqual([]);
    const ended = await row("old-server");
    expect(ended.getByRole("img", { name: "Ended" })).toBeTruthy();
    expect(ended.getAllByText("Ended on Feb 1, 2026")).not.toEqual([]);
  });

  it("starts closed to everyone", async () => {
    installFakeServer(base(list()));
    renderApp(accesses);
    expect(await screen.findByText("Closed to the outside")).toBeTruthy();
    expect(await button("New access")).toBeTruthy();
  });

  it("makes one, and shows its password only once", async () => {
    const password = "made-by-the-server-01";
    const server = installFakeServer(
      base({
        ...list(),
        [`POST ${REGISTRY}/accesses`]: withStatus(201, { access: access(), settings: "applied", password }),
      }),
    );
    renderApp(accesses);

    fireEvent.click(await button("New access"));
    const form = within(await screen.findByRole("dialog", { name: "New access" }));
    type(form.getByLabelText(/^Name/), "shop-server");
    type(form.getByLabelText(/^Images/), `${ADDRESS}/team/site\nteam/worker, team/site`);
    fireEvent.click(form.getByRole("button", { name: "Create access" }));

    const shown = within(await screen.findByRole("dialog", { name: "The password of shop-server" }));
    expect(shown.getByText(password)).toBeTruthy();
    expect(shown.getByText("It works now.")).toBeTruthy();
    expect(shown.getByText(`docker login ${ADDRESS} -u shop-server`)).toBeTruthy();
    expect(server.calls.find((call) => call.method === "POST")?.body).toEqual({
      name: "shop-server",
      images: ["team/site", "team/worker"],
      level: "pull",
      expiresAt: null,
    });

    fireEvent.click(shown.getByRole("button", { name: "I have copied it" }));
    await waitFor(() => expect(screen.queryByText(password)).toBeNull());
  });

  it("leaves a password on the screen when the list can't be read again", async () => {
    const password = "made-by-the-server-03";
    const server = installFakeServer(
      base({
        [`POST ${REGISTRY}/accesses/x1/password`]: { access: access(), settings: "applied", password },
      }),
    );
    const app = renderApp(accesses);

    await openMenu("Actions for shop-server", "New password");
    server.set({ [`GET ${REGISTRY}/accesses`]: refusal(500, "internal_error") });
    fireEvent.click(await button("Make a new password"));

    expect(await screen.findByText(password)).toBeTruthy();
    const { queryKey } = accessesQuery("shop", "images");
    await waitFor(() => expect(app.queryClient.getQueryState(queryKey)?.status).toBe("error"));
    expect(screen.getByText(password)).toBeTruthy();
  });

  it("sends nothing before the name, the images and the date make sense", async () => {
    const server = installFakeServer(base(list()));
    renderApp(accesses);

    fireEvent.click(await button("New access"));
    const form = within(await screen.findByRole("dialog", { name: "New access" }));
    const submit = () =>
      fireEvent.submit(
        form.getByRole("button", { name: "Create access" }).closest("form") as HTMLFormElement,
      );
    submit();
    expect(await form.findByText("Give it a name.")).toBeTruthy();
    expect(form.getByText("Name at least one image.")).toBeTruthy();

    type(form.getByLabelText(/^Name/), "Shop Server");
    type(form.getByLabelText(/^Images/), "team/site:1.2.0");
    type(form.getByLabelText(/^Until/), "2026-01-01");
    submit();
    expect(await form.findByText(/Use lowercase letters/)).toBeTruthy();
    expect(form.getByText(/team\/site:1\.2\.0 isn't an image's name/)).toBeTruthy();
    expect(form.getByText("That day has passed.")).toBeTruthy();
    expect(server.calls.filter((call) => call.method === "POST")).toEqual([]);
  });

  it("changes one without its password, and leaves its end where it was", async () => {
    const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const server = installFakeServer(
      base({
        ...list(access({ expiresAt })),
        [`PUT ${REGISTRY}/accesses/x1`]: { access: access({ level: "push" }), settings: "pending" },
      }),
    );
    renderApp(accesses);

    await openMenu("Actions for shop-server", "Change");
    const form = within(await screen.findByRole("dialog", { name: "Change shop-server" }));
    expect((form.getByLabelText(/^Images/) as HTMLTextAreaElement).value).toBe("team/*");
    expect((form.getByLabelText(/^Until/) as HTMLInputElement).value).toBe(dayOf(expiresAt));
    expect(form.queryByLabelText(/^Name/)).toBeNull();
    fireEvent.click(form.getByRole("button", { name: "Download and send" }));
    fireEvent.click(form.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(server.calls.find((call) => call.method === "PUT")?.body).toEqual({
        images: ["team/*"],
        level: "push",
        expiresAt,
      }),
    );
    expect(
      await screen.findByText(/shop-server is changed\. The registry has not taken it in yet/),
    ).toBeTruthy();
  });

  it("gives a new password after a warning", async () => {
    const password = "made-by-the-server-02";
    const server = installFakeServer(
      base({
        [`POST ${REGISTRY}/accesses/x1/password`]: { access: access(), settings: "stopped", password },
      }),
    );
    renderApp(accesses);

    await openMenu("Actions for shop-server", "New password");
    const warning = within(
      await screen.findByRole("dialog", { name: "Make a new password for shop-server?" }),
    );
    expect(warning.getByText(/stops working within seconds/)).toBeTruthy();
    expect(server.calls.filter((call) => call.method === "POST")).toEqual([]);
    fireEvent.click(warning.getByRole("button", { name: "Make a new password" }));

    const shown = within(await screen.findByRole("dialog", { name: "The password of shop-server" }));
    expect(shown.getByText(password)).toBeTruthy();
    expect(shown.getByText(/The registry is stopped/)).toBeTruthy();
  });

  it("deletes one once its name is typed", async () => {
    const server = installFakeServer(
      base({ [`DELETE ${REGISTRY}/accesses/x1`]: { id: "x1", settings: "applied" } }),
    );
    renderApp(accesses);

    await openMenu("Actions for shop-server", "Delete");
    const dialog = within(await screen.findByRole("dialog", { name: "Delete the access shop-server?" }));
    type(dialog.getByRole("textbox"), "shop-server");
    fireEvent.click(dialog.getByRole("button", { name: "Delete access" }));

    await waitFor(() =>
      expect(server.calls.find((call) => call.method === "DELETE")?.body).toEqual({ confirm: "shop-server" }),
    );
    expect(await screen.findByText("shop-server is deleted")).toBeTruthy();
  });

  it.each(["viewer", "operator"])(
    "asks for nothing on behalf of one who may not see them: %s",
    async (role) => {
      const server = installFakeServer(base(memberAs(role)));
      renderApp(accesses);

      expect(await screen.findByText("For maintainers")).toBeTruthy();
      expect(server.calls.filter((call) => call.path === `${REGISTRY}/accesses`)).toEqual([]);
    },
  );

  it("opens to a maintainer of the project", async () => {
    installFakeServer(base(memberAs("maintainer")));
    renderApp(accesses);
    expect(await button("Actions for shop-server")).toBeTruthy();
  });
});

describe("the domains of a registry", () => {
  const domains = `${PAGE}/domains`;

  it("gives the name Docker takes, and no page to open", async () => {
    installFakeServer(base());
    renderApp(domains);

    expect(await button("Copy the address")).toBeTruthy();
    expect(screen.getByText(ADDRESS)).toBeTruthy();
    expect(screen.queryByText(domain.url)).toBeNull();
    expect(screen.queryByText(domain.internalUrl)).toBeNull();
    expect(document.querySelector(`a[href="${domain.url}"]`)).toBeNull();
  });

  it("asks for a name alone, and warns when it is not in HTTPS", async () => {
    const server = installFakeServer(
      base({
        [`GET ${SERVICE}/domains`]: { domains: [] },
        [`POST ${SERVICE}/domains`]: withStatus(201, domain),
      }),
    );
    renderApp(domains);

    fireEvent.click(await button("Add domain"));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.queryByLabelText(/^Path/)).toBeNull();
    expect(dialog.queryByLabelText(/^Port/)).toBeNull();
    expect(dialog.queryByText(/refuses to sign in/)).toBeNull();
    fireEvent.click(dialog.getByRole("switch", { name: "HTTPS" }));
    expect(dialog.getByText(/refuses to sign in/)).toBeTruthy();
    fireEvent.click(dialog.getByRole("switch", { name: "HTTPS" }));

    type(dialog.getByLabelText(/^Host/), ADDRESS);
    fireEvent.click(dialog.getByRole("button", { name: /Create|Add|Save/ }));
    await waitFor(() =>
      expect(server.calls.find((call) => call.method === "POST")?.body).toMatchObject({
        host: ADDRESS,
        path: "/",
        port: 5000,
        https: true,
        redirectTo: null,
        wildcard: false,
      }),
    );
  });
});

describe("the domains of a registry, for somebody who doesn't give out its accesses", () => {
  it("are only to look at, and say why", async () => {
    installFakeServer(base(memberAs("operator")));
    renderApp(`${PAGE}/domains`);

    expect(await screen.findByText(/^Every password for this registry goes where/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add domain" })).toBeNull();
    const row = within(screen.getByText(ADDRESS).closest("li") as HTMLElement);
    expect(row.getAllByRole("button")).toHaveLength(1);
  });
});

describe("the deployments of a registry", () => {
  it("shows what happened, without versions to go back to or an address that deploys", async () => {
    const server = installFakeServer(
      base({ [`GET ${SERVICE}/deployments`]: { items: [], nextCursor: null } }),
    );
    renderApp(`${PAGE}/deployments`);

    await waitFor(() =>
      expect(server.calls.some((call) => call.path === `${SERVICE}/deployments`)).toBe(true),
    );
    expect(await screen.findByText("Nothing deployed yet")).toBeTruthy();
    expect(server.calls.filter((call) => /\/releases$|\/deployments\/trigger$/.test(call.path))).toEqual([]);
  });
});
