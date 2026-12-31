// @vitest-environment jsdom
import "../../testing/browser-stubs";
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
import {
  AS_MAINTAINER,
  AS_OPERATOR,
  AS_VIEWER,
  buildOf,
  COMMIT,
  entryOf,
  GITHUB_REFUSED,
  HUB,
  LONG_AGO,
  listOf,
  settingsOf,
  tagOf,
} from "./testing";

afterEach(resetApp);

const IMAGE = "/projects/shop/images/app";
const posted = (calls: Array<{ method: string; path: string; body: unknown }>) =>
  calls.filter(({ method }) => method !== "GET");

describe("the images page", () => {
  it("shows how each image is doing, with its last build", async () => {
    installFakeServer({
      "GET /images": listOf({
        items: [
          entryOf(),
          entryOf({
            name: "worker",
            lastBuild: buildOf({
              imageName: "worker",
              number: 3,
              status: "failed",
              ref: { kind: "branch", name: "main" },
              names: [{ name: "main", moves: true, outcomes: { [HUB]: "pending" } }],
              digest: null,
              sizeBytes: null,
              problem: { code: "build_out_of_memory", message: "Killed" },
            }),
          }),
          entryOf({
            name: "tools",
            lastBuild: null,
            rules: [],
            watch: false,
            followed: false,
            watchedAt: null,
          }),
        ],
      }),
    });
    renderApp("/images");

    const all = within(await screen.findByRole("region", { name: "All images" }));
    const rows = all.getAllByRole("listitem").filter((row) => row.querySelector("a") !== null);
    // By name, and each with its own state.
    expect(rows.map((row) => row.querySelector("a")?.textContent)).toEqual([
      "shop/app",
      "shop/tools",
      "shop/worker",
    ]);
    const [app, tools, worker] = rows.map((row) => within(row));
    expect(app?.getByText("Built")).toBeTruthy();
    expect(app?.getByText("1.2.3")).toBeTruthy();
    expect(app?.getByText(/3m/)).toBeTruthy();
    expect(tools?.getByText("Never built · Only built by hand")).toBeTruthy();
    expect(worker?.getByText(/The build needed more memory/)).toBeTruthy();
    // One failure among them is what the page counts first.
    expect(screen.getByText("1 problem")).toBeTruthy();
  });

  it("says which tags and branches each is built from, and leads to where that changes", async () => {
    const rules = [
      { on: "branch", pattern: "main" },
      { on: "tag", pattern: "v{version}" },
      { on: "branch", pattern: "release/{name}" },
    ] as const;
    installFakeServer({
      "GET /images": listOf({
        items: [entryOf({ rules: [...rules] }), entryOf({ name: "tools", rules: [] })],
      }),
      [`GET ${IMAGE}`]: entryOf({ rules: [...rules] }),
      [`GET ${IMAGE}/settings`]: settingsOf(),
    });
    const page = renderApp("/images");

    const all = within(await screen.findByRole("region", { name: "All images" }));
    const [app, tools] = all.getAllByRole("listitem").filter((row) => row.querySelector("a") !== null);
    expect(within(tools as HTMLElement).getAllByRole("link")).toHaveLength(1);
    fireEvent.click(
      within(app as HTMLElement).getByRole("link", {
        name: "Tag v{version} · Branches main, release/{name}",
      }),
    );
    await expectLocation(page, "/images/shop/app/settings");
  });

  it("says once what holds several images, and leaves each its own state", async () => {
    installFakeServer({
      "GET /images": listOf({
        items: [
          entryOf({ troubles: [GITHUB_REFUSED.id], repositoryProblem: GITHUB_REFUSED.problem }),
          entryOf({
            name: "worker",
            troubles: [GITHUB_REFUSED.id],
            repositoryProblem: GITHUB_REFUSED.problem,
          }),
        ],
        troubles: [GITHUB_REFUSED],
      }),
    });
    renderApp("/images");

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("GitHub no longer accepts the panel's account");
    expect(alert.textContent).toContain("Bad credentials");
    expect(alert.textContent).toContain("It holds 2 images");
    expect(within(alert).getByRole("link", { name: "Open the GitHub settings" }).getAttribute("href")).toBe(
      "/settings/server/github",
    );
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getAllByText("Built · On hold")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "0 Need attention" })).toBeTruthy();
  });

  it("lists what runs, then what waits and why, and cancels from there", async () => {
    const running = buildOf({ status: "running", number: 8, finishedAt: null, digest: null });
    const next = buildOf({
      status: "waiting",
      number: 9,
      wait: { reason: "turn", problem: null, ahead: 0 },
      actionId: null,
      startedAt: null,
      finishedAt: null,
    });
    const later = buildOf({
      status: "waiting",
      number: 10,
      wait: { reason: "turn", problem: null, ahead: 3 },
      actionId: null,
      startedAt: null,
      finishedAt: null,
    });
    const server = installFakeServer({
      "GET /images": listOf({ items: [entryOf()], queue: [running, next, later] }),
      [`POST ${IMAGE}/builds/9/cancel`]: buildOf({ number: 9, status: "cancelled" }),
    });
    renderApp("/images");

    const queue = within(await screen.findByRole("region", { name: "Builds under way" }));
    expect(queue.getByText("1 building · 2 waiting")).toBeTruthy();
    expect(queue.getAllByRole("link").map((link) => link.textContent)).toEqual([
      "shop/app #8",
      "shop/app #9",
      "shop/app #10",
    ]);
    expect(queue.getByText(/^Starts in a moment/)).toBeTruthy();
    expect(queue.getByText(/^3 builds before it/)).toBeTruthy();

    fireEvent.click(queue.getByRole("button", { name: "Cancel build #9 of shop/app" }));
    await waitFor(() => expect(posted(server.calls)).toHaveLength(1));
    expect(posted(server.calls)[0]?.path).toBe(`${IMAGE}/builds/9/cancel`);
    expect(await screen.findByText("Build #9 cancelled")).toBeTruthy();
  });

  it("asks a panel with nothing ready for a server and a registry first", async () => {
    installFakeServer({ "GET /images": listOf({ ready: { server: true, destination: false } }) });
    renderApp("/images");

    expect(await screen.findByText("No image yet")).toBeTruthy();
    expect(screen.getAllByRole("img", { name: "Done" })).toHaveLength(1);
    expect(screen.getAllByRole("img", { name: "To do" })).toHaveLength(1);
    expect(screen.getByRole("link", { name: "Open Image building" }).getAttribute("href")).toBe(
      "/settings/server/image-building",
    );
    expect(screen.queryByRole("link", { name: "New image" })).toBeNull();
  });

  it("offers the first image once both are there, and to an administrator only", async () => {
    installFakeServer({ "GET /images": listOf() });
    renderApp("/images");
    expect((await screen.findByRole("link", { name: "New image" })).getAttribute("href")).toBe("/images/new");
    resetApp();

    installFakeServer({ ...AS_VIEWER, "GET /images": listOf({ canCreate: false }) });
    renderApp("/images");
    expect(await screen.findByText(/An administrator creates the images/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "New image" })).toBeNull();
    expect(screen.queryByText("Before the first image")).toBeNull();
  });

  it("filters by what is typed and says when nothing is left", async () => {
    installFakeServer({
      "GET /images": listOf({
        items: Array.from({ length: 9 }, (_, index) => entryOf({ name: `app-${index}` })),
      }),
    });
    renderApp("/images");

    const search = await screen.findByRole("searchbox", { name: "Find an image" });
    fireEvent.change(search, { target: { value: "app-4" } });
    expect(screen.getAllByRole("link", { name: /^shop\/app-/ })).toHaveLength(1);
    fireEvent.change(search, { target: { value: "nothing-like-it" } });
    expect(screen.getByText("No image matches.")).toBeTruthy();
  });

  it("says what went wrong and tries again", async () => {
    const server = installFakeServer({
      "GET /images": withStatus(500, { error: { code: "internal", message: "It broke." } }),
    });
    renderApp("/images");

    const retry = await screen.findByRole("button", { name: "Try again" });
    server.set({ "GET /images": listOf({ items: [entryOf()] }) });
    fireEvent.click(retry);
    expect(await screen.findByRole("link", { name: "shop/app" })).toBeTruthy();
  });

  it("is in the bar of whoever has an image to see", async () => {
    installFakeServer({ ...AS_VIEWER, "GET /images": listOf({ canCreate: false, items: [entryOf()] }) });
    renderApp("/activity");
    expect((await screen.findAllByRole("link", { name: "Images" })).length).toBeGreaterThan(0);
    resetApp();

    const server = installFakeServer({ ...AS_VIEWER, "GET /images": listOf({ canCreate: false }) });
    renderApp("/activity");
    await waitFor(() => expect(server.calls.some(({ path }) => path === "/images")).toBe(true));
    expect((await screen.findAllByRole("link", { name: "Activity" })).length).toBeGreaterThan(0);
    expect(screen.queryByRole("link", { name: "Images" })).toBeNull();
  });
});

describe("the page of an image", () => {
  const routes = (more: FakeRoute = {}): FakeRoute => ({
    "GET /images": listOf({ items: [entryOf()] }),
    [`GET ${IMAGE}`]: entryOf(),
    [`GET ${IMAGE}/settings`]: settingsOf(),
    [`GET ${IMAGE}/builds`]: { items: [buildOf()], next: null },
    [`GET ${IMAGE}/tags`]: { items: [tagOf()], total: 1 },
    [`GET ${IMAGE}/refs`]: {
      items: [
        { kind: "branch", name: "main", commit: COMMIT },
        { kind: "tag", name: "v1.3.0", commit: COMMIT },
        { kind: "tag", name: "nightly", commit: COMMIT },
      ],
      cut: false,
    },
    ...more,
  });

  it("says that its repository can't be read, and not when that was last tried", async () => {
    const problem = { code: "repository_access", message: "Refused", params: {} };
    const image = entryOf({ repositoryProblem: problem });
    installFakeServer({ ...routes, "GET /images": listOf({ items: [image] }), [`GET ${IMAGE}`]: image });
    renderApp("/images/shop/app");
    expect(await screen.findByText(/Repository not read/)).toBeTruthy();
    expect(screen.queryByText(/Repository read/)).toBeNull();
    expect(screen.getByRole("link", { name: "Project shop" }).getAttribute("href")).toBe("/projects/shop");
  });

  it("says that its server is gone, and that its builds wait for another one", async () => {
    const wait = {
      reason: "server_gone",
      problem: { code: "server_gone", message: "Gone", params: { server: "far" } },
      ahead: 0,
    } as const;
    const next = buildOf({ status: "waiting", wait, actionId: null, startedAt: null, finishedAt: null });
    const image = entryOf({ server: null, lostServer: "far", lastBuild: next, waiting: 1 });
    installFakeServer(
      routes({
        "GET /images": listOf({ items: [image], queue: [next] }),
        [`GET ${IMAGE}`]: image,
        [`GET ${IMAGE}/builds`]: { items: [next], next: null },
      }),
    );
    const app = renderApp("/images");
    expect(await screen.findByText(/^No server any more/)).toBeTruthy();
    expect(screen.getByText(/^Its server is gone: another one has to be chosen/)).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "shop/app" }));
    await expectLocation(app, "/images/shop/app");
    expect(await screen.findByText(/Was built on far/)).toBeTruthy();
    expect((await screen.findByRole("alert")).textContent).toContain("which is no longer one of the panel's");
  });

  it("goes on with older builds, one page at a time", async () => {
    const server = installFakeServer(
      routes({
        [`GET ${IMAGE}/builds`]: (_body: unknown, url: URL) =>
          url.searchParams.get("before") === null
            ? { items: [buildOf()], next: 7 }
            : { items: [buildOf({ number: 6, status: "failed" })], next: null },
      }),
    );
    renderApp("/images/shop/app");

    expect(await screen.findByRole("heading", { level: 1, name: "app" })).toBeTruthy();
    expect(await screen.findByRole("link", { name: "Build #7" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show older builds" }));
    expect(await screen.findByRole("link", { name: "Build #6" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show older builds" })).toBeNull();
    expect(posted(server.calls)).toEqual([]);
  });

  it("builds a Git tag, shows what it will be called, and goes to the build", async () => {
    const started = buildOf({ number: 8, status: "waiting", actionId: null, startedAt: null });
    const server = installFakeServer(
      routes({
        [`POST ${IMAGE}/builds`]: withStatus(202, started),
        [`GET ${IMAGE}/builds/8`]: started,
      }),
    );
    const app = renderApp("/images/shop/app");

    fireEvent.click(await screen.findByRole("button", { name: "Build" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Build app" }));
    fireEvent.change(await dialog.findByRole("combobox", { name: "Git tag" }), {
      target: { value: "v1.3.0" },
    });
    expect(await dialog.findByText("1.3.0")).toBeTruthy();
    expect(dialog.getByText("latest")).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Build" }));

    await expectLocation(app, "/images/shop/app/builds/8");
    expect(posted(server.calls)).toEqual([
      {
        method: "POST",
        path: `${IMAGE}/builds`,
        body: { ref: { kind: "tag", name: "v1.3.0" }, fresh: false, replace: false },
      },
    ]);
  });

  it("asks for a name where no rule gives one, and lets an operator know who can", async () => {
    installFakeServer(routes({ ...AS_MAINTAINER }));
    renderApp("/images/shop/app");
    fireEvent.click(await screen.findByRole("button", { name: "Build" }));
    let dialog = within(await screen.findByRole("dialog", { name: "Build app" }));
    fireEvent.change(await dialog.findByRole("combobox", { name: "Git tag" }), {
      target: { value: "nightly" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Build" }));
    expect(await dialog.findByText("Give it a name: no rule does.")).toBeTruthy();
    resetApp();

    installFakeServer(routes({ ...AS_OPERATOR }));
    renderApp("/images/shop/app");
    fireEvent.click(await screen.findByRole("button", { name: "Build" }));
    dialog = within(await screen.findByRole("dialog", { name: "Build app" }));
    fireEvent.change(await dialog.findByRole("combobox", { name: "Git tag" }), {
      target: { value: "nightly" },
    });
    expect(await dialog.findByText(/Whoever maintains the project can give it one/)).toBeTruthy();
    expect(dialog.queryByRole("textbox", { name: "Names" })).toBeNull();
  });

  it.each([
    ["a maintainer", AS_MAINTAINER],
    ["an operator", AS_OPERATOR],
  ])("builds a commit for %s who gives it no name, and says why it can't", async (_, role) => {
    const notFollowed = {
      code: "commit_not_followed",
      message: "No branch leads there.",
      params: { commit: COMMIT.slice(0, 12) },
    };
    const server = installFakeServer(
      routes({ ...role, [`POST ${IMAGE}/builds`]: withStatus(409, { error: notFollowed }) }),
    );
    renderApp("/images/shop/app");
    fireEvent.click(await screen.findByRole("button", { name: "Build" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Build app" }));
    fireEvent.click(await dialog.findByRole("button", { name: "Commit" }));
    fireEvent.change(dialog.getByRole("textbox", { name: "Commit" }), { target: { value: COMMIT } });
    expect(await dialog.findByText(/called after the commit and the number of its build/)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Build" }));
    expect((await dialog.findByRole("alert")).textContent).toContain(
      `No branch and no Git tag that the rules of this image take leads to ${COMMIT.slice(0, 12)}.`,
    );
    expect(posted(server.calls).map(({ body }) => body)).toEqual([
      { ref: { kind: "commit", name: COMMIT }, fresh: false, replace: false },
    ]);
  });

  it("looks at the repository there and then, and tells what it found", async () => {
    const server = installFakeServer(
      routes({ [`POST ${IMAGE}/look`]: { builds: 0, tooMany: null, moved: ["v1.2.3"] } }),
    );
    renderApp("/images/shop/app");
    fireEvent.click(await screen.findByRole("button", { name: "Look now" }));
    expect(await screen.findByText("Git tags moved: v1.2.3")).toBeTruthy();
    expect(posted(server.calls).map(({ path }) => path)).toEqual([`${IMAGE}/look`]);
  });

  it("gives a viewer the state and the history, and nothing to press", async () => {
    installFakeServer(
      routes({
        ...AS_VIEWER,
        [`GET ${IMAGE}`]: entryOf({ repository: null }),
        [`GET ${IMAGE}/builds`]: {
          items: [buildOf({ status: "failed", repository: null, recipe: null })],
          next: null,
        },
        [`GET ${IMAGE}/builds/7`]: buildOf({ status: "failed", repository: null, recipe: null }),
      }),
    );
    const app = renderApp("/images/shop/app");

    fireEvent.click(await screen.findByRole("link", { name: "Build #7" }));
    await expectLocation(app, "/images/shop/app/builds/7");
    expect(await screen.findByText("The operators of the project can read the log.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Build again" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Give a name" })).toBeNull();
    expect(screen.queryByText("Recipe")).toBeNull();
  });
});

describe("the page of a build", () => {
  const LOG = {
    id: "act7",
    type: "image.build",
    title: "Build shop/app",
    status: "running",
    projectName: "shop",
    serviceName: null,
    error: null,
    createdAt: LONG_AGO,
    startedAt: LONG_AGO,
    finishedAt: null,
    hasLog: true,
    actorEmail: null,
    origin: "system",
    originDetail: null,
    log: "#1 load build definition\n",
    logTruncated: false,
    logSeq: 1,
  };

  it("shows the log as it is written, and where each name went", async () => {
    installFakeServer({
      [`GET ${IMAGE}/builds/7`]: buildOf({
        status: "running",
        finishedAt: null,
        digest: null,
        sizeBytes: null,
        names: [{ name: "1.2.3", moves: false, outcomes: { [HUB]: "pending" } }],
        requestKey: "ticket-12/build",
      }),
      "GET /actions/act7": LOG,
    });
    const app = renderApp("/images/shop/app/builds/7");

    expect(await screen.findByRole("heading", { level: 1, name: "Build #7" })).toBeTruthy();
    expect(await screen.findByText(/load build definition/)).toBeTruthy();
    app.emit("action:act7", { kind: "log", seq: 2, line: "#2 RUN bun install" });
    expect(await screen.findByText(/RUN bun install/)).toBeTruthy();
    const names = within(screen.getByRole("region", { name: "Names" }));
    expect(names.getByRole("columnheader", { name: HUB })).toBeTruthy();
    expect(names.getByText("Waiting for the build")).toBeTruthy();
    expect(screen.getByText("docker/Dockerfile")).toBeTruthy();
    expect(screen.getByText("ticket-12/build")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  });

  it.each([
    [660_000_000, true],
    [260_000_000, false],
  ])("says it weighs much more than the image before, and only then: %d", async (sizeBytes, isSaid) => {
    installFakeServer({
      [`GET ${IMAGE}/builds/7`]: buildOf({ sizeBytes, sizeBefore: 250_000_000 }),
      "GET /actions/act7": { ...LOG, status: "succeeded", finishedAt: LONG_AGO },
    });
    renderApp("/images/shop/app/builds/7");
    expect(await screen.findByRole("heading", { level: 1, name: "Build #7" })).toBeTruthy();
    expect(screen.queryByText(/^\d+(\.\d+)? MB more than the image before$/) !== null).toBe(isSaid);
  });

  it("says why it failed, in the reader's words then in the program's, and starts it again", async () => {
    const server = installFakeServer({
      [`GET ${IMAGE}/builds/7`]: buildOf({
        status: "failed",
        digest: null,
        sizeBytes: null,
        names: [{ name: "1.2.3", moves: false, outcomes: { [HUB]: "pending" } }],
        problem: {
          code: "build_failed",
          message: "A step failed.",
          params: { step: "RUN npm ci", reason: "exit code: 1" },
        },
      }),
      "GET /actions/act7": { ...LOG, status: "failed", finishedAt: LONG_AGO },
      [`POST ${IMAGE}/builds/7/retry`]: withStatus(202, buildOf({ number: 8, status: "waiting" })),
      [`GET ${IMAGE}/builds/8`]: buildOf({ number: 8, status: "waiting", actionId: null }),
    });
    const app = renderApp("/images/shop/app/builds/7");

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("RUN npm ci");
    expect(alert.textContent).toContain("exit code: 1");
    expect(screen.getByText("Not given")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Build again" }));
    await expectLocation(app, "/images/shop/app/builds/8");
    expect(posted(server.calls).map(({ path }) => path)).toEqual([`${IMAGE}/builds/7/retry`]);
    expect(await screen.findByText("The log begins with the build.")).toBeTruthy();
  });

  it("leaves to a maintainer the build whose names somebody chose, and says how often it waited", async () => {
    const build = buildOf({ status: "failed", chosen: true, returns: 2, actionId: null });
    installFakeServer({ ...AS_OPERATOR, [`GET ${IMAGE}/builds/7`]: build });
    renderApp("/images/shop/app/builds/7");
    const again = await screen.findByRole("button", { name: "Build again" });
    expect(again.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText("went back in line 2 times")).toBeTruthy();
  });

  it("does not offer to give a version twice", async () => {
    const server = installFakeServer({
      [`GET ${IMAGE}/builds/7`]: buildOf(),
      "GET /actions/act7": { ...LOG, status: "succeeded", finishedAt: LONG_AGO },
    });
    renderApp("/images/shop/app/builds/7");
    const again = await screen.findByRole("button", { name: "Build again" });
    expect(again.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(again);
    expect(posted(server.calls)).toEqual([]);
  });

  it("opens nothing for a number that is no number", async () => {
    const server = installFakeServer({});
    renderApp("/images/shop/app/builds/7..");
    await waitFor(() => expect(server.calls.length).toBeGreaterThan(0));
    expect(server.calls.some(({ path }) => path.includes("/builds/"))).toBe(false);
  });
});

describe("the names of an image", () => {
  it("shows the build each name leads to, and gives one to an image already built", async () => {
    const server = installFakeServer({
      "GET /images": listOf({ items: [entryOf()] }),
      [`GET ${IMAGE}`]: entryOf(),
      [`GET ${IMAGE}/builds`]: { items: [buildOf(), buildOf({ number: 6, digest: null })], next: null },
      [`GET ${IMAGE}/tags`]: {
        items: [tagOf({ movedTo: COMMIT }), tagOf({ name: "latest", moves: true })],
        total: 2,
      },
      [`POST ${IMAGE}/tags`]: withStatus(202, {
        id: "act9",
        type: "image.tag",
        title: "Give prod",
        status: "queued",
        projectName: "shop",
        serviceName: null,
        error: null,
        createdAt: LONG_AGO,
        startedAt: null,
        finishedAt: null,
        hasLog: false,
        actorEmail: null,
      }),
    });
    renderApp("/images/shop/app/names");

    const names = within(await screen.findByRole("list", { name: "Names" }));
    expect(names.getByText("a version, given once")).toBeTruthy();
    expect(names.getByText(/Its Git tag was moved to 0123456789ab since/)).toBeTruthy();
    expect(names.getByRole("button", { name: `Copy ${HUB}:latest` })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Give a name" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Give a name to an image" }));
    fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), { target: { value: "prod" } });
    fireEvent.click(dialog.getByRole("button", { name: "Give a name" }));
    expect(await dialog.findByText("Choose a build.")).toBeTruthy();

    // Only a build that made an image is on offer.
    fireEvent.keyDown(dialog.getByRole("combobox", { name: "Build" }), { key: "Enter" });
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["#7 · v1.2.3"]);
    fireEvent.keyDown(options[0] as HTMLElement, { key: "Enter" });
    fireEvent.click(dialog.getByRole("button", { name: "Give a name" }));
    await waitFor(() => expect(posted(server.calls)).toHaveLength(1));
    expect(posted(server.calls)[0]).toEqual({
      method: "POST",
      path: `${IMAGE}/tags`,
      body: { name: "prod", build: 7, replace: false },
    });
  });
});
