// @vitest-environment jsdom
import "../../../../testing/browser-stubs";
import {
  type ActionEntry,
  actionsTopic,
  type BoxDependencies,
  type DependencyAdvisory,
  type DependencyPackage,
  type DependencyProject,
  type DependencyReport,
  type DependencyUpdate,
  type DependencyUpdateResult,
  type ServiceDetail,
} from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { i18n } from "../../../../i18n";
import {
  type FakeRoute,
  installFakeServer,
  renderApp,
  resetApp,
  SIGNED_IN,
  withStatus,
} from "../../../../testing/appHarness";

afterEach(async () => {
  resetApp();
  await i18n.changeLanguage("en");
});

const SERVICE = "/projects/shop/services/dev";
const PATH = `${SERVICE}/box/dependencies`;
const PAGE = "/projects/shop/box/dev/dependencies";

const service: ServiceDetail = {
  projectName: "shop",
  name: "dev",
  type: "box",
  status: "running",
  replicas: { running: 1, desired: 1 },
  activeAction: null,
  runtimeUncertain: null,
  wake: ["succeeded"],
  lastDeployedAt: "2026-12-08T10:00:00.000Z",
  createdAt: "2026-12-01T10:00:00.000Z",
  source: { type: "dockerfile", dockerfile: "FROM alpine:3.24.4\n" },
  notes: "",
  notesHidden: false,
  stopped: false,
  primaryUrl: null,
  pendingChanges: false,
  answering: null,
};

const found = (name: string, overrides: Partial<DependencyPackage> = {}): DependencyPackage => ({
  name,
  direct: true,
  development: false,
  constraint: "^1.0",
  current: "1.0.0",
  compatible: "1.1.0",
  latest: null,
  deprecated: null,
  ...overrides,
});

const advisory = (packageName: string, overrides: Partial<DependencyAdvisory> = {}): DependencyAdvisory => ({
  id: "CVE-2026-0001",
  packageName,
  severity: "high",
  title: "Something can be read that shouldn't be",
  affected: "<1.1.0",
  url: "https://advisories.example.com/CVE-2026-0001",
  ...overrides,
});

const project = (overrides: Partial<DependencyProject> = {}): DependencyProject => ({
  folder: ".",
  manager: "composer",
  problem: null,
  nodeMismatch: null,
  directCount: 12,
  packages: [],
  advisories: [],
  advisoriesProblem: null,
  omitted: 0,
  ...overrides,
});

const report = (
  projects: DependencyProject[],
  overrides: Partial<DependencyReport> = {},
): DependencyReport => ({
  actionId: "c1",
  checkedAt: "2026-12-15T09:00:00.000Z",
  projects,
  projectsOmitted: 0,
  simulated: false,
  ...overrides,
});

const result = (name: string, overrides: Partial<DependencyUpdateResult> = {}): DependencyUpdateResult => ({
  name,
  from: "1.0.0",
  wanted: "1.1.0",
  to: "1.1.0",
  outcome: "updated",
  reason: null,
  brokenPatches: [],
  ...overrides,
});

const state = (overrides: Partial<BoxDependencies> = {}): BoxDependencies => ({
  unavailable: null,
  report: null,
  lastUpdate: null,
  ...overrides,
});

const action = (type: string, overrides: Partial<ActionEntry> = {}): ActionEntry => ({
  id: "a1",
  type,
  title: "Something in shop/dev",
  status: "queued",
  phase: null,
  projectName: "shop",
  serviceName: "dev",
  createdAt: "2026-12-15T10:00:00.000Z",
  startedAt: null,
  finishedAt: null,
  error: null,
  hasLog: true,
  actorEmail: "admin@example.com",
  origin: "session",
  originDetail: null,
  ...overrides,
});

/** What the panel reads of an Action that is still going on. */
const underWay = (entry: ActionEntry) => ({ ...entry, log: "", logTruncated: false, logSeq: 0 });

const base = (extra: FakeRoute = {}): FakeRoute => ({
  "GET /projects": { projects: [{ name: "shop", createdAt: "2026-12-01T10:00:00.000Z", services: [] }] },
  [`GET ${SERVICE}`]: service,
  [`GET ${SERVICE}/metrics`]: withStatus(404, { error: { code: "not_found", message: "Not found." } }),
  ...extra,
});

/** A button that says why it can't be used stays reachable, so it isn't `disabled`. */
const isOff = (button: HTMLElement) => button.getAttribute("aria-disabled") === "true";
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const choice = (name: string, version: string) =>
  screen.getByRole("checkbox", { name: `Update ${name} to ${version}` }) as HTMLInputElement;
const bodyOf = (server: ReturnType<typeof installFakeServer>, path: string) =>
  server.calls.find((call) => call.method === "POST" && call.path === path)?.body;

describe("the packages of a box", () => {
  it("wait for a first deployment", async () => {
    installFakeServer(base({ [`GET ${PATH}`]: state({ unavailable: "not_deployed" }) }));
    renderApp(PAGE);

    expect(await screen.findByText("Nothing to check yet")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Check" })).toBeNull();
  });

  it("are listed by a check, which changes nothing", async () => {
    const check = (overrides: Partial<ActionEntry> = {}) => action("box.dependencies-check", overrides);
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: state(),
        [`POST ${PATH}/check`]: check(),
        "GET /actions/a1": underWay(check({ status: "running" })),
      }),
    );
    const app = renderApp(PAGE);

    expect(await screen.findByText("No check yet")).toBeTruthy();
    fireEvent.click(button("Check"));
    expect(await screen.findByRole("region", { name: "Checking the packages" })).toBeTruthy();
    expect(screen.queryByText("No check yet")).toBeNull();

    server.set({
      [`GET ${PATH}`]: state({
        report: report([
          project({ packages: [found("example/mail")], advisories: [advisory("example/mail")] }),
          project({ folder: "theme", manager: "npm", directCount: 1 }),
        ]),
      }),
    });
    app.emit(actionsTopic, check({ status: "succeeded" }));
    expect(await screen.findByText("Check finished")).toBeTruthy();

    const root = within(await screen.findByRole("region", { name: /^The workspace's root/ }));
    expect(
      root.getByText("12 packages asked for, 1 of them with a newer version · 1 known vulnerability"),
    ).toBeTruthy();
    const link = root.getByRole("link", { name: /^CVE-2026-0001/ });
    expect(link.getAttribute("href")).toBe("https://advisories.example.com/CVE-2026-0001");
    expect(link.getAttribute("rel")).toContain("noopener");

    const theme = within(screen.getByRole("region", { name: /^theme/ }));
    expect(theme.getByText("Everything is up to date")).toBeTruthy();
    expect(button("Check again")).toBeTruthy();
  });

  it("say what a check was refused for", async () => {
    installFakeServer(
      base({
        [`GET ${PATH}`]: state(),
        [`POST ${PATH}/check`]: withStatus(409, {
          error: { code: "box_not_running", message: "The box is stopped. Start it first." },
        }),
      }),
    );
    renderApp(PAGE);

    fireEvent.click(await screen.findByRole("button", { name: "Check" }));
    expect(await screen.findByText("The check did not finish")).toBeTruthy();
    expect(isOff(button("Check"))).toBe(false);
  });

  it("say what could not be read, and what to do about it", async () => {
    installFakeServer(
      base({
        [`GET ${PATH}`]: state({
          report: report(
            [
              project({ folder: "one", manager: "pnpm", problem: { code: "tool_missing", detail: "" } }),
              project({
                folder: "two",
                manager: "yarn",
                problem: { code: "unsupported", detail: "Yarn 4" },
              }),
              project({
                folder: "three",
                problem: { code: "failed", detail: "composer.json is not valid JSON" },
                packages: [found("example/mail")],
                omitted: 3,
              }),
              project({ folder: "four", advisoriesProblem: "The registry did not answer." }),
            ],
            { projectsOmitted: 2, simulated: true },
          ),
        }),
      }),
    );
    renderApp(PAGE);

    const one = within(await screen.findByRole("region", { name: /^one/ }));
    expect(one.getByText("This box doesn't have pnpm")).toBeTruthy();
    expect(one.getByRole("link", { name: "Add it in Modules" }).getAttribute("href")).toBe(
      "/projects/shop/box/dev/modules",
    );
    // Nothing was read, so there is nothing to count.
    expect(one.queryByText(/asked for/)).toBeNull();
    expect(
      within(screen.getByRole("region", { name: /^two/ })).getByText(/^Yarn 4 isn't a version/),
    ).toBeTruthy();

    const three = within(screen.getByRole("region", { name: /^three/ }));
    expect(three.getByText("composer.json is not valid JSON")).toBeTruthy();
    expect(three.getByText("3 more entries were found and are not listed.")).toBeTruthy();
    expect(three.getByText("example/", { exact: false })).toBeTruthy();

    const four = within(screen.getByRole("region", { name: /^four/ }));
    expect(four.getByText("The registry did not answer.")).toBeTruthy();
    // Not known isn't the same as none.
    expect(four.getByText("12 packages asked for, 0 of them with a newer version")).toBeTruthy();
    expect(four.getByText("No newer version was found.")).toBeTruthy();

    expect(
      screen.getByText("Only 4 projects are checked at once. 2 more were found and not checked."),
    ).toBeTruthy();
    expect(screen.getByText(/^These packages are made up/)).toBeTruthy();
  });

  it("can be read by a viewer, not updated", async () => {
    const server = installFakeServer(
      base({
        "GET /auth/session": {
          ...SIGNED_IN,
          user: { ...SIGNED_IN.user, role: "member", hostAdmin: false },
        },
        "GET /auth/identity": {
          user: { id: "u1", email: "member@example.com", role: "member" },
          credential: { kind: "session" },
          projects: [{ name: "shop", role: "viewer" }],
          allProjects: null,
          operations: [],
        },
        [`GET ${PATH}`]: state({ report: report([project({ packages: [found("example/mail")] })]) }),
      }),
    );
    renderApp(PAGE);

    expect(await screen.findByText(/^example\//)).toBeTruthy();
    await waitFor(() => expect(isOff(button("Check again"))).toBe(true));
    fireEvent.click(choice("example/mail", "1.1.0"));
    expect(isOff(button("Update 1 package"))).toBe(true);
    fireEvent.click(button("Update 1 package"));
    fireEvent.click(button("Check again"));
    expect(server.calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("stay readable while the box is stopped", async () => {
    installFakeServer(
      base({
        [`GET ${PATH}`]: state({
          unavailable: "not_running",
          report: report([project({ packages: [found("example/mail")] })]),
        }),
      }),
    );
    renderApp(PAGE);

    expect(await screen.findByText(/^example\//)).toBeTruthy();
    expect(isOff(button("Check again"))).toBe(true);
  });
});

describe("choosing what to update", () => {
  const PACKAGES = [
    found("example/mail"),
    found("example/http", { latest: "2.0.0" }),
    found("example/old", {
      compatible: null,
      latest: null,
      deprecated: { message: "Nobody looks after it.", replacement: "example/new" },
    }),
    found("example/inside", { direct: false, constraint: null }),
    found("example/leaky", { direct: false, constraint: null, development: true }),
  ];

  it("takes one version of each package, and warns when the manifest has to change", async () => {
    installFakeServer(
      base({
        [`GET ${PATH}`]: state({
          report: report([project({ packages: PACKAGES, advisories: [advisory("example/leaky")] })]),
        }),
      }),
    );
    renderApp(PAGE);

    expect(await screen.findByText("Nobody looks after it. Replaced by example/new.")).toBeTruthy();
    // What another package brought in shows up when something in it is vulnerable, or on demand.
    expect(screen.queryByRole("checkbox", { name: "Update example/inside to 1.1.0" })).toBeNull();
    expect(choice("example/leaky", "1.1.0")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "Also show the 1 package brought in by others" }));
    expect(choice("example/inside", "1.1.0")).toBeTruthy();

    expect(isOff(button("Update"))).toBe(true);
    fireEvent.click(button("Tick the vulnerable ones"));
    expect(choice("example/leaky", "1.1.0").checked).toBe(true);
    expect(button("Update 1 package")).toBeTruthy();
    fireEvent.click(button("Clear"));
    fireEvent.click(button("Tick every allowed version"));
    expect(button("Update 4 packages")).toBeTruthy();
    expect(screen.queryByText(/goes past what the project allows/)).toBeNull();

    fireEvent.click(choice("example/http", "2.0.0"));
    expect(choice("example/http", "1.1.0").checked).toBe(false);
    expect(button("Update 4 packages")).toBeTruthy();
    expect(
      screen.getByText(/^1 version goes past what the project allows: composer\.json will be changed/),
    ).toBeTruthy();
    fireEvent.click(choice("example/http", "2.0.0"));
    expect(button("Update 3 packages")).toBeTruthy();
  });

  it("finds a package in a long list, shown by parts", async () => {
    const packages = Array.from({ length: 60 }, (_, index) => found(`example/package-${index}`));
    installFakeServer(
      base({
        [`GET ${PATH}`]: state({ report: report([project({ directCount: 60, packages })]) }),
      }),
    );
    renderApp(PAGE);

    const search = await screen.findByRole("searchbox", { name: "Search a package" });
    const rows = () => screen.getAllByRole("checkbox", { name: /^Update example/ });
    expect(rows()).toHaveLength(50);
    fireEvent.click(button("Show 10 more"));
    expect(rows()).toHaveLength(60);

    fireEvent.change(search, { target: { value: "PACKAGE-5" } });
    // 5 itself, then 50 to 59.
    expect(rows()).toHaveLength(11);
    // What is out of sight isn't ticked without being seen.
    fireEvent.click(button("Tick every allowed version"));
    fireEvent.change(search, { target: { value: "" } });
    expect(button("Update 11 packages")).toBeTruthy();
    fireEvent.change(search, { target: { value: "nothing-like-it" } });
    expect(screen.getByText("No package matches.")).toBeTruthy();
    expect(button("Update 11 packages")).toBeTruthy();
  });

  it("asks for each package apart, then says what became of each", async () => {
    const update = (overrides: Partial<ActionEntry> = {}) => action("box.dependencies-update", overrides);
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: state({
          report: report([
            project({ folder: "theme", manager: "npm", packages: [found("left"), found("@example/right")] }),
          ]),
        }),
        [`POST ${PATH}/update`]: update(),
        "GET /actions/a1": underWay(update({ status: "running" })),
      }),
    );
    const app = renderApp(PAGE);

    fireEvent.click(await screen.findByRole("checkbox", { name: "Update left to 1.1.0" }));
    fireEvent.click(choice("@example/right", "1.1.0"));
    fireEvent.click(button("Update 2 packages"));
    expect(await screen.findByRole("region", { name: "Updating the packages" })).toBeTruthy();
    expect(bodyOf(server, `${PATH}/update`)).toEqual({
      folder: "theme",
      manager: "npm",
      packages: [
        { name: "left", to: "compatible" },
        { name: "@example/right", to: "compatible" },
      ],
    });
    expect(isOff(button("Check again"))).toBe(true);

    const lastUpdate: DependencyUpdate = {
      actionId: "a1",
      finishedAt: "2026-12-15T10:01:00.000Z",
      folder: "theme",
      manager: "npm",
      results: [
        result("left"),
        result("@example/right", { to: "1.0.0", outcome: "failed", reason: "It needs left 2 or later." }),
      ],
    };
    server.set({
      [`GET ${PATH}`]: state({
        report: report([project({ folder: "theme", manager: "npm", packages: [found("@example/right")] })], {
          actionId: "a1",
          checkedAt: "2026-12-15T10:02:00.000Z",
        }),
        lastUpdate,
      }),
    });
    app.emit(actionsTopic, update({ status: "succeeded" }));
    expect(await screen.findByText("Update finished")).toBeTruthy();

    const results = within(await screen.findByRole("list", { name: "Last update" })).getAllByRole("listitem");
    // What is left to deal with comes first.
    expect(results.map((row) => row.textContent)).toEqual([
      "Refused@example/right1.0.0, asked for 1.1.0It needs left 2 or later.",
      "Updatedleft1.0.0 → 1.1.0",
    ]);
    expect(screen.getByText(/1 package updated out of 2/)).toBeTruthy();
    expect(screen.getByText(/Its new versions are in package-lock\.json/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Commit them in the Git tab" }).getAttribute("href")).toBe(
      "/projects/shop/box/dev/repository",
    );
    // Another report starts with nothing ticked.
    expect(choice("@example/right", "1.1.0").checked).toBe(false);
    expect(screen.queryByText(/^This list is from before the last update/)).toBeNull();
  });

  it("says that the list is older than the last update", async () => {
    const results = Array.from({ length: 9 }, (_, index) =>
      result(`example/package-${index}`, { to: "1.0.0", outcome: "skipped" }),
    );
    installFakeServer(
      base({
        [`GET ${PATH}`]: state({
          report: report([project({ packages: [found("example/mail")] })]),
          lastUpdate: {
            actionId: "u1",
            finishedAt: "2026-12-15T09:30:00.000Z",
            folder: ".",
            manager: "composer",
            results,
          },
        }),
      }),
    );
    renderApp(PAGE);

    expect(await screen.findByText(/^This list is from before the last update/)).toBeTruthy();
    const rows = () => within(screen.getByRole("list", { name: "Last update" })).getAllByRole("listitem");
    expect(rows()).toHaveLength(8);
    fireEvent.click(button("Show all 9 packages"));
    expect(rows()).toHaveLength(9);
    // Nothing was updated, so there is nothing to commit.
    expect(screen.queryByRole("link", { name: "Commit them in the Git tab" })).toBeNull();
  });
});

describe("the Node.js a project asks for", () => {
  const asking = (available: string | null) =>
    project({
      folder: `with-${available ?? "none"}`,
      manager: "yarn",
      nodeMismatch: { wanted: ">=26.15.0", current: "26.13.0", available },
    });

  it("is said when the box has another, with what to do about it", async () => {
    installFakeServer(
      base({
        [`GET ${PATH}`]: state({ report: report([asking("26.15.0"), asking("28.1.0"), asking(null)]) }),
      }),
    );
    renderApp(PAGE);

    const region = (name: string) => within(screen.getByRole("region", { name: new RegExp(`^${name}`) }));
    expect(await screen.findAllByText("This project asks for another Node.js")).toHaveLength(3);
    const same = region("with-26.15.0");
    expect(same.getByText(/^It asks for >=26\.15\.0, and this box has 26\.13\.0\./)).toBeTruthy();
    expect(same.getByText(/Deploy the box again to get 26\.15\.0\./)).toBeTruthy();
    expect(same.getByRole("link", { name: "Open Modules" }).getAttribute("href")).toBe(
      "/projects/shop/box/dev/modules",
    );
    expect(region("with-28.1.0").getByText(/Choose Node\.js 28 in Modules/)).toBeTruthy();
    const none = region("with-none");
    expect(none.getByText(/This panel has no version that suits it yet\./)).toBeTruthy();
    expect(none.queryByRole("link")).toBeNull();
  });
});

describe("the patches a project makes to its packages", () => {
  const PATCH = "patches/left+1.0.0.patch";
  const LOST = `${PATCH} no longer applies after this update, so the change it makes to a package would be lost.`;
  const refused = (name: string, patches = [PATCH]) =>
    result(name, { to: "1.0.0", outcome: "failed", reason: LOST, brokenPatches: patches });
  const after = (results: DependencyUpdateResult[], packages: DependencyPackage[]) =>
    state({
      report: report([project({ folder: "theme", manager: "npm", packages })], { actionId: "u1" }),
      lastUpdate: {
        actionId: "u1",
        finishedAt: "2026-12-15T09:30:00.000Z",
        folder: "theme",
        manager: "npm",
        results,
      },
    });

  it("hold an update back until it is asked for all the same", async () => {
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: after(
          [refused("left"), refused("right"), refused("gone")],
          [found("left"), found("right", { compatible: "1.0.1", latest: "1.1.0" })],
        ),
        [`POST ${PATH}/update`]: action("box.dependencies-update"),
        "GET /actions/a1": underWay(action("box.dependencies-update", { status: "running" })),
      }),
    );
    renderApp(PAGE);

    expect(await screen.findAllByText(LOST)).toHaveLength(3);
    // The last check no longer has that version of the third one, so there is nothing to ask for.
    expect(screen.getAllByRole("button", { name: /^Update anyway/ })).toHaveLength(2);
    fireEvent.click(button("Update anyway: right"));
    expect(await screen.findByRole("region", { name: "Updating the packages" })).toBeTruthy();
    expect(bodyOf(server, `${PATH}/update`)).toEqual({
      folder: "theme",
      manager: "npm",
      packages: [{ name: "right", to: "latest" }],
      allowBrokenPatches: true,
    });
    expect(isOff(button("Update anyway: left"))).toBe(true);
  });

  it("are spoken of in the person's language, with why one could not be tried in its manager's words", async () => {
    await i18n.changeLanguage("fr");
    const cut = 'The network failed: The "https://example.com/left.patch" file could not be downloaded';
    installFakeServer(
      base({
        [`GET ${PATH}`]: after(
          [
            { ...refused("left"), reason: `${LOST}\n${cut}` },
            result("right", { to: "1.0.0", outcome: "failed", reason: "Peer dependencies don't match." }),
          ],
          [],
        ),
      }),
    );
    renderApp(PAGE);

    const [left, right] = within(
      await screen.findByRole("list", { name: "Dernière mise à jour" }),
    ).getAllByRole("listitem");
    expect(left?.textContent).toContain(
      `${PATCH} ne s'applique plus après cette mise à jour : la modification qu'il apporte à un paquet serait perdue.\n${cut}`,
    );
    expect(left?.textContent).not.toContain("no longer applies");
    expect(right?.textContent).toContain("Peer dependencies don't match.");
  });

  it("are named as what is left to do on an update kept without them", async () => {
    installFakeServer(
      base({
        [`GET ${PATH}`]: after(
          [
            result("right"),
            result("left", { brokenPatches: [PATCH] }),
            result("both", { brokenPatches: [PATCH, "patches/both+1.0.0.patch"] }),
          ],
          [],
        ),
      }),
    );
    renderApp(PAGE);

    const rows = within(await screen.findByRole("list", { name: "Last update" })).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      `Updatedleft1.0.0 → 1.1.0${PATCH} no longer applies to this version, so the change it made is missing. Make the patch again, or remove it if this version doesn't need it.`,
      `Updatedboth1.0.0 → 1.1.0These patches no longer apply to this version, so the changes they made are missing: ${PATCH}, patches/both+1.0.0.patch. Make them again, or remove those this version doesn't need.`,
      "Updatedright1.0.0 → 1.1.0",
    ]);
    expect(screen.queryByRole("button", { name: /^Update anyway/ })).toBeNull();
  });
});
