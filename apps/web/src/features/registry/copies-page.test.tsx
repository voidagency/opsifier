// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type { RegistryCopies, RegistryCopy, RegistryOverview, ServiceDetail } from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeRoute,
  type FakeServer,
  installFakeServer,
  renderApp,
  resetApp,
  SIGNED_IN,
  withStatus,
} from "../../testing/appHarness";
import { nameForCopy, nameIn, switchObstacle, worstOf } from "./copies-values";

afterEach(resetApp);

const LONG_AGO = "2026-01-01T00:00:00.000Z";
const GB = 1024 ** 3;
const service = (name: string) => `/projects/shop/services/${name}`;
const registry = (name: string) => `${service(name)}/registry`;
const page = (name: string, tab = "copies") => `/projects/shop/registry/${name}/${tab}`;

const detail = (name: string): ServiceDetail => ({
  projectName: "shop",
  name,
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
  primaryUrl: null,
  pendingChanges: false,
  answering: null,
});

const overview = (overrides: Partial<RegistryOverview> = {}): RegistryOverview => ({
  state: "answering",
  settings: "applied",
  address: "registry.example.com",
  otherAddresses: [],
  https: true,
  images: 12,
  lastPushedAt: LONG_AGO,
  usedBytes: 30 * GB,
  freeBytes: 200 * GB,
  disk: "server",
  accesses: { total: 2, ended: 0 },
  copyOf: null,
  ...overrides,
});

const copy = (overrides: Partial<RegistryCopy> = {}): RegistryCopy => ({
  project: "shop",
  service: "images-copy",
  node: "north",
  state: "current",
  sameServer: false,
  problem: null,
  currentAt: LONG_AGO,
  comparedAt: LONG_AGO,
  missing: { versions: 0, bytes: 0 },
  versions: 120,
  leaving: 0,
  stopped: null,
  onlyHere: [],
  onlyHereDiffering: 0,
  onlyHereTotal: 0,
  ...overrides,
});

const family = (overrides: Partial<RegistryCopies> = {}): RegistryCopies => ({
  role: "original",
  original: {
    project: "shop",
    service: "images",
    node: null,
    state: "answering",
    address: "registry.example.com",
    https: true,
    versions: 120,
    bytes: 30 * GB,
  },
  copies: [],
  hidden: 0,
  places: [
    { node: "main", label: "Office", sameServer: true, freeBytes: 200 * GB, obstacle: null },
    { node: "north", label: null, sameServer: false, freeBytes: 500 * GB, obstacle: null },
    { node: "south", label: null, sameServer: false, freeBytes: null, obstacle: "silent" },
  ],
  switching: null,
  ...overrides,
});

const lost = (state: "silent" | "gone"): RegistryCopies["original"] => ({
  ...family().original,
  state,
  address: null,
  https: false,
  versions: null,
  bytes: null,
});

const base = (copies: RegistryCopies, extra: FakeRoute = {}): FakeRoute => ({
  "GET /projects": { projects: [{ name: "shop", createdAt: LONG_AGO, services: [] }] },
  [`GET ${service("images")}`]: detail("images"),
  [`GET ${service("images-copy")}`]: detail("images-copy"),
  [`GET ${registry("images")}`]: overview(),
  [`GET ${registry("images-copy")}`]: overview({
    address: null,
    https: false,
    accesses: { total: 0, ended: 0 },
    copyOf: { project: "shop", service: "images" },
  }),
  [`GET ${registry("images")}/copies`]: copies,
  [`GET ${registry("images-copy")}/copies`]: { ...copies, role: "copy" },
  ...extra,
});

const button = (name: string | RegExp) => screen.findByRole("button", { name });
const sent = (server: FakeServer) =>
  server.calls.filter(({ method }) => method !== "GET").map(({ method, path, body }) => [method, path, body]);
const as = (role: string): FakeRoute => ({
  "GET /auth/session": { ...SIGNED_IN, user: { ...SIGNED_IN.user, role: "member", hostAdmin: false } },
  "GET /auth/identity": {
    user: { id: "u1", email: "member@example.com", role: "member" },
    credential: { kind: "session" },
    projects: [{ name: "shop", role }],
    allProjects: null,
    operations: [],
  },
});

describe("the copies of a registry", () => {
  it("offers a first one on another server than its own, under a name that is free", async () => {
    const server = installFakeServer(
      base(family(), {
        [`POST ${registry("images")}/copies`]: withStatus(201, family({ copies: [copy()] })),
      }),
    );
    renderApp(page("images"));

    expect(await screen.findByText("No copy yet")).toBeTruthy();
    fireEvent.click(await button("Make a copy"));
    const dialog = within(await screen.findByRole("dialog", { name: "Make a copy of images" }));
    expect((dialog.getByRole("textbox") as HTMLInputElement).value).toBe("images-copy");
    expect(dialog.getByRole("combobox").textContent).toContain("north, 500 GB free");
    expect(dialog.queryByText(/only protects from a mistake/)).toBeNull();

    fireEvent.click(dialog.getByRole("button", { name: "Make the copy" }));
    await waitFor(() =>
      expect(sent(server)).toEqual([
        ["POST", `${registry("images")}/copies`, { name: "images-copy", node: "north" }],
      ]),
    );
    expect(await screen.findByText("images-copy is starting, then takes all images has")).toBeTruthy();
  });

  it("says what is in the way of another server, and what one on the same is worth", async () => {
    const [own, north] = family().places;
    if (own === undefined || north === undefined) {
      throw new Error("There are two servers.");
    }
    installFakeServer(base(family({ places: [own, { ...north, obstacle: "no-address" }] })));
    renderApp(page("images"));
    fireEvent.click(await button("Make a copy"));

    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByRole("combobox").textContent).toContain("Office, 200 GB free");
    expect(dialog.getByText(/^On the same server, a copy only protects from a mistake/)).toBeTruthy();
    expect(dialog.getByText(/it has none in HTTPS yet/)).toBeTruthy();
    expect(dialog.getByRole("link", { name: "Open its domains" })).toBeTruthy();
  });

  it("warns of a disk that is short, and makes none when no server can take it", async () => {
    const [, north] = family().places;
    if (north === undefined) {
      throw new Error("There are two servers.");
    }
    const server = installFakeServer(base(family({ places: [{ ...north, freeBytes: 31 * GB }] })));
    const app = renderApp(page("images"));
    fireEvent.click(await button("Make a copy"));
    expect(await screen.findByText(/There are 31 GB left there, and the images take 30 GB/)).toBeTruthy();
    app.unmount();

    server.set({
      [`GET ${registry("images")}/copies`]: family({ places: [{ ...north, obstacle: "closed" }] }),
    });
    renderApp(page("images"));
    fireEvent.click(await button("Make a copy"));
    const submit = await button("Make the copy");
    expect(submit.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(submit);
    expect(sent(server)).toEqual([]);
  });

  it("says how far each one is, and why it is late", async () => {
    installFakeServer(
      base(
        family({
          copies: [
            copy({ service: "one" }),
            copy({
              service: "two",
              state: "copying",
              missing: { versions: 12, bytes: Math.round(3.4 * GB) },
              sameServer: true,
              node: null,
            }),
            copy({ service: "three", state: "late", problem: "full", currentAt: null }),
          ],
          hidden: 1,
        }),
      ),
    );
    renderApp(page("images"));

    expect(await screen.findByText(/^It has everything\. Compared/)).toBeTruthy();
    expect(screen.getByText("12 versions to copy (3.4 GB)")).toBeTruthy();
    expect(screen.getByText("Same server")).toBeTruthy();
    expect(screen.getByText(/^The disk of the copy is almost full/)).toBeTruthy();
    expect(screen.getByText("It never had everything yet.")).toBeTruthy();
    expect(screen.getByText("1 more copy is in a project you have no part in.")).toBeTruthy();
    expect(screen.getByText("120 versions, 30 GB")).toBeTruthy();
    // Three of them, and one out of sight.
    expect((await button("Make a copy")).getAttribute("aria-disabled")).toBe("true");
  });

  it("lets go of what left the original at once only when somebody agrees", async () => {
    const stopped = family({ copies: [copy({ stopped: 812, leaving: 0 })] });
    const server = installFakeServer(
      base(stopped, { [`POST ${registry("images-copy")}/copy/removals`]: stopped }),
    );
    renderApp(page("images"));
    expect(await screen.findByText("812 versions left the original at once")).toBeTruthy();
    fireEvent.click(await button("Let them go"));
    const dialog = within(await screen.findByRole("dialog", { name: "Let 812 versions leave the copy?" }));
    fireEvent.click(dialog.getByRole("button", { name: "Let them go" }));
    await waitFor(() =>
      expect(sent(server)).toEqual([["POST", `${registry("images-copy")}/copy/removals`, { versions: 812 }]]),
    );
  });

  it("lists what only the copy has, each version with the page it is deleted on", async () => {
    installFakeServer(
      base(
        family({
          copies: [
            copy({
              onlyHere: [
                { image: "team/site", tag: "dev", bytes: GB, pushedAt: LONG_AGO, differs: true },
                { image: "team/site", tag: "v9", bytes: GB, pushedAt: LONG_AGO, differs: false },
              ],
              onlyHereDiffering: 1,
              onlyHereTotal: 140,
            }),
          ],
        }),
      ),
    );
    renderApp(page("images"));
    const link = await screen.findByRole("link", { name: "team/site:v9" });
    expect(link.getAttribute("href")).toContain("/projects/shop/registry/images-copy/images?image=team");
    expect(screen.getByText(/^140 versions were never in images/)).toBeTruthy();
    expect(screen.getByText("2 of 140 are listed.")).toBeTruthy();
    expect(screen.getByText(/^Under 1 tag, images has another version/)).toBeTruthy();
    const row = screen.getByRole("link", { name: "team/site:dev" }).closest("tr") as HTMLElement;
    expect(within(row).getByText("images has another version under this tag.")).toBeTruthy();
    expect(screen.getAllByText("images has another version under this tag.")).toHaveLength(1);
  });

  it("compares one with its original when somebody asks", async () => {
    const server = installFakeServer(
      base(family({ copies: [copy()] }), {
        ...as("operator"),
        [`POST ${registry("images-copy")}/copy/check`]: family({ copies: [copy()] }),
      }),
    );
    renderApp(page("images"));
    fireEvent.click(await button("Compare now"));
    await waitFor(() =>
      expect(sent(server)).toEqual([["POST", `${registry("images-copy")}/copy/check`, undefined]]),
    );
    // The rest is for a maintainer.
    expect(screen.queryByRole("button", { name: "Make a copy" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Put in the place/ })).toBeNull();
    expect(screen.getByText(/An administrator or a maintainer of this project makes copies/)).toBeTruthy();
  });

  it("only shows them to somebody who can only look", async () => {
    installFakeServer(base(family({ copies: [copy()] }), as("viewer")));
    renderApp(page("images"));
    expect(await screen.findByText(/^It has everything/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Compare now" })).toBeNull();
  });
});

describe("putting a copy in the place of its original", () => {
  const SWITCH = `POST ${registry("images-copy")}/copy/switch`;
  const started = withStatus(202, {
    id: "a1",
    type: "registry.switch",
    title: "Put shop/images-copy in the place of shop/images",
    status: "running",
    projectName: "shop",
    serviceName: "images-copy",
    phase: null,
    error: null,
    actorEmail: null,
    createdAt: LONG_AGO,
    startedAt: LONG_AGO,
    finishedAt: null,
  });

  it("says what it changes, and takes the name of the copy", async () => {
    const server = installFakeServer(base(family({ copies: [copy()] }), { [SWITCH]: started }));
    renderApp(page("images"));
    fireEvent.click(await button("Put in the place of images"));
    const dialog = within(
      await screen.findByRole("dialog", { name: "Put images-copy in the place of images?" }),
    );
    expect(dialog.getByText("Images can be downloaded all along.")).toBeTruthy();
    expect(dialog.getByText(/What is refused meanwhile has to be sent again/)).toBeTruthy();
    const confirm = dialog.getByRole("button", { name: "Put it in its place" });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "images-copy" } });
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(sent(server)).toEqual([
        ["POST", SWITCH.slice(5), { confirm: "images-copy", withoutOriginal: false }],
      ]),
    );
  });

  it.each(["answering", "silent"] as const)(
    "names the tags under which people get another version, when the original is %s",
    async (state) => {
      const onlyHere = ["dev", "a", "b", "c", "d", "e"].map((tag) => ({
        image: "site",
        tag,
        bytes: GB,
        pushedAt: LONG_AGO,
        differs: true,
      }));
      const changed = copy({ onlyHere, onlyHereDiffering: 6, onlyHereTotal: 6 });
      const original = state === "silent" ? lost(state) : family().original;
      installFakeServer(base(family({ original, copies: [changed] })));
      renderApp(page("images"));
      fireEvent.click(await button("Put in the place of images"));
      const dialog = within(await screen.findByRole("dialog"));
      const said =
        "Under site:dev, site:a, site:b, site:c, site:d, and 1 more tag, images-copy has another version than images. That is the one people get from then on.";
      expect(dialog.getByText(said)).toBeTruthy();
    },
  );

  it("says what is lost with an original that does not answer, from the page of the copy", async () => {
    const server = installFakeServer(
      base(
        family({ original: lost("silent"), copies: [copy({ state: "late", problem: "original-silent" })] }),
        { [SWITCH]: started },
      ),
    );
    renderApp(page("images-copy"));
    expect(await screen.findByText(/^images does not answer\. The copy keeps all it has/)).toBeTruthy();
    fireEvent.click(await button("Put in the place of images"));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText("images does not answer")).toBeTruthy();
    expect(dialog.getByText(/What was sent since is not in it/)).toBeTruthy();
    expect(dialog.getByText(/If images comes back, it becomes a copy/)).toBeTruthy();
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "images-copy" } });
    fireEvent.click(dialog.getByRole("button", { name: "Put it in its place all the same" }));
    await waitFor(() =>
      expect(sent(server)[0]?.[2]).toEqual({ confirm: "images-copy", withoutOriginal: true }),
    );
  });

  it("makes no other copy of an original that was deleted", async () => {
    installFakeServer(
      base(
        family({
          original: lost("gone"),
          copies: [
            copy({
              state: "late",
              problem: "original-gone",
              onlyHere: [{ image: "site", tag: "v9", bytes: GB, pushedAt: LONG_AGO, differs: false }],
              onlyHereTotal: 1,
            }),
          ],
          places: [],
        }),
      ),
    );
    renderApp(page("images-copy"));
    expect(await screen.findByText(/^images was deleted\. The copy keeps all it has/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Make a copy" })).toBeNull();
    expect(screen.queryByRole("link", { name: "images" })).toBeNull();
    // Nothing can be sent to it any more, and it will not be a copy of this one either.
    expect(screen.queryByText("Only in this copy")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Put in the place of images" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      dialog.getByText(/takes its address, its accesses with their passwords, what it opens to the projects/),
    ).toBeTruthy();
    expect(dialog.queryByText(/becomes its copy/)).toBeNull();
  });

  it("goes by what the original does now, when the panel says that it stopped answering", async () => {
    const server = installFakeServer(
      base(family({ copies: [copy()] }), {
        [SWITCH]: withStatus(409, { error: { code: "registry_original_silent", message: "Silent." } }),
      }),
    );
    renderApp(page("images"));
    fireEvent.click(await button("Put in the place of images"));
    const dialog = within(await screen.findByRole("dialog"));
    server.set({
      [`GET ${registry("images")}/copies`]: family({ original: lost("silent"), copies: [copy()] }),
    });
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "images-copy" } });
    fireEvent.click(dialog.getByRole("button", { name: "Put it in its place" }));
    expect(await dialog.findByText(/Confirm again to put the copy in its place all the same/)).toBeTruthy();
    expect(await dialog.findByRole("button", { name: "Put it in its place all the same" })).toBeTruthy();
  });

  it("shows one under way, and starts nothing else meanwhile", async () => {
    installFakeServer(base(family({ copies: [copy()], switching: "a1" })));
    renderApp(page("images"));
    expect(await screen.findByText("A copy is taking the place of images")).toBeTruthy();
    expect(await button("See how far it is")).toBeTruthy();
    expect((await button("Put in the place of images")).getAttribute("aria-disabled")).toBe("true");
    expect((await button("Make a copy")).getAttribute("aria-disabled")).toBe("true");
    expect(screen.queryByRole("button", { name: "Compare now" })).toBeNull();
  });
});

describe("the pages of a copy", () => {
  it("say that it is one, and don't ask for an address", async () => {
    installFakeServer(base(family({ copies: [copy()] })));
    renderApp(page("images-copy", ""));
    expect(await screen.findByText("This registry is a copy of images")).toBeTruthy();
    expect(screen.getByText("None: it is a copy")).toBeTruthy();
    expect(screen.queryByText("It has no address yet")).toBeNull();
    const accesses = screen.getByRole("link", { name: "Those of images" });
    expect(accesses.getAttribute("href")).toBe(page("images", "accesses"));
  });

  it.each([
    ["accesses", "The accesses are those of the original", "Open the accesses of images"],
    ["cleanup", "The clean-up is that of the original", "Open the clean-up of images"],
    ["domains", "A copy has no address", "Open the domains of images"],
  ])("lead to the original for its %s", async (tab, title, open) => {
    const server = installFakeServer(base(family({ copies: [copy()] })));
    renderApp(page("images-copy", tab));
    expect(await screen.findByText(title)).toBeTruthy();
    expect(screen.getByRole("link", { name: open }).getAttribute("href")).toBe(page("images", tab));
    expect(server.calls.some(({ path }) => path === `${registry("images-copy")}/${tab}`)).toBe(false);
  });

  it("say what goes when one is deleted, and what stays when its original is", async () => {
    installFakeServer(base(family({ copies: [copy()] })));
    const openDialog = async () => {
      fireEvent.keyDown(await button("More actions"), { key: "Enter" });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Destroy registry" }));
      return within(await screen.findByRole("dialog"));
    };
    const app = renderApp(page("images-copy"));
    expect(await (await openDialog()).findByText("This copy. images goes on without it.")).toBeTruthy();
    app.unmount();

    renderApp(page("images"));
    const dialog = await openDialog();
    expect(await dialog.findByText(/^Its copy stays as it is, with its own images/)).toBeTruthy();
  });
});

describe("how the copies of a registry are read", () => {
  it("names a registry with its project only when that is another one", () => {
    expect(nameIn("shop", { project: "shop", service: "images" })).toBe("images");
    expect(nameIn("shop", { project: "tools", service: "images" })).toBe("tools/images");
  });

  it("finds a name that no copy has", () => {
    expect(nameForCopy("images", [])).toBe("images-copy");
    const taken = [copy(), copy({ service: "images-copy-2" })];
    expect(nameForCopy("images", taken)).toBe("images-copy-3");
  });

  it("is as badly as the worst of them", () => {
    expect(worstOf([])).toBeNull();
    expect(worstOf([copy(), copy({ state: "copying" })])).toBe("copying");
    expect(worstOf([copy({ state: "late" }), copy({ state: "waiting" })])).toBe("late");
  });

  it("lets a copy take over from a lost original, even with a switch that waits for it", () => {
    const { original } = family();
    const fresh = copy({ currentAt: null });
    expect(switchObstacle({ original, switching: null }, copy())).toBeNull();
    expect(switchObstacle({ original, switching: null }, fresh)).toBe("behind");
    expect(switchObstacle({ original, switching: "a1" }, copy())).toBe("running");
    expect(switchObstacle({ original: lost("silent"), switching: "a1" }, copy())).toBeNull();
    expect(switchObstacle({ original: lost("gone"), switching: null }, fresh)).toBeNull();
    expect(switchObstacle({ original, switching: null }, copy({ problem: "silent" }))).toBe("silent");
  });
});
