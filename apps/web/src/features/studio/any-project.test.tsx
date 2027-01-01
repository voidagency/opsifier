// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type { StudioAppDetail, StudioGithubKey, StudioLook, StudioSetup } from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeRoute,
  installFakeServer,
  renderApp,
  resetApp,
  SIGNED_IN,
  withStatus,
} from "../../testing/appHarness";

afterEach(resetApp);

const SITE: StudioSetup = {
  directory: "apps/site",
  node: "26",
  install: null,
  command: "yarn dev",
  port: 3000,
  host: null,
};

const detail = (overrides: Partial<StudioAppDetail> = {}): StudioAppDetail => ({
  project: "studio-site",
  service: "preview",
  workspaceDir: "/projects/site",
  previewUrl: "https://studio-site-preview.app.example.com",
  previewStatus: "running",
  agentMode: "own",
  agentStatus: "running",
  lastConversation: null,
  viewing: null,
  paused: null,
  repository: {
    host: "bitbucket.org",
    label: "bitbucket.org/team/site",
    url: "https://bitbucket.org/team/site",
    pushesTo: "studio/site",
    madeFrom: "develop",
    mergeUrl: "https://bitbucket.org/team/site/pull-requests/new?source=studio%2Fsite&t=1",
  },
  setup: SITE,
  site: null,
  siteStatus: null,
  conversations: [],
  ...overrides,
});

const APP = "/projects/studio-site/services/preview/studio";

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
  "GET /settings/studio/models": { models: [] },
  "GET /settings/studio/github-keys": { keys: [] },
  "GET /studio/models": { active: null, models: [] },
  [`GET ${APP}`]: detail(),
  [`POST ${APP}/sync`]: {
    state: "current",
    branch: "studio/site",
    pulled: 0,
    behind: 0,
    ahead: 0,
    changed: 0,
    blocking: [],
    previewRestarted: false,
    reason: null,
  },
  ...extra,
});

const look = (overrides: Partial<StudioLook> = {}): StudioLook => ({
  repository: {
    host: "bitbucket.org",
    label: "bitbucket.org/team/site",
    url: "https://bitbucket.org/team/site",
  },
  branch: "develop",
  name: "site",
  servers: [
    { directory: "apps/site", packageName: "site", framework: "Next.js", setup: SITE },
    {
      directory: "apps/docs",
      packageName: "docs",
      framework: "Next.js",
      setup: { ...SITE, directory: "apps/docs", port: 3100 },
    },
  ],
  places: [],
  ...overrides,
});

const choose = async (name: string, option: string) => {
  fireEvent.click(screen.getByRole("combobox", { name }));
  fireEvent.click(await screen.findByRole("option", { name: option }));
};

describe("adding a project when each has an agent server of its own", () => {
  /** Types the repository's address and has the panel look at it. */
  const lookAt = async (repository: string, branch = "") => {
    // The empty list offers it too, next to the page's own button.
    fireEvent.click((await screen.findAllByRole("button", { name: "Add a project" }))[0] as HTMLElement);
    fireEvent.change(await screen.findByLabelText("Repository"), { target: { value: repository } });
    if (branch !== "") {
      fireEvent.change(screen.getByLabelText("Branch"), { target: { value: branch } });
    }
    fireEvent.click(screen.getByRole("button", { name: "Look at it" }));
  };
  const sent = (server: { calls: Array<{ method: string; path: string; body?: unknown }> }, path: string) =>
    server.calls.filter((call) => call.method === "POST" && call.path === path).map((call) => call.body);

  it("shows what the repository has, and keeps the agent to a branch of its own", async () => {
    const server = installFakeServer(
      base({ "POST /studio/projects/look": look(), "POST /studio/projects": detail() }),
    );
    const rendered = renderApp("/studio");
    await lookAt("https://bitbucket.org/team/site", "develop");

    expect(await screen.findByRole("heading", { name: "Add bitbucket.org/team/site" })).toBeTruthy();
    expect(sent(server, "/studio/projects/look")).toEqual([
      { repository: "https://bitbucket.org/team/site", branch: "develop" },
    ]);
    expect(screen.getByText("The branch develop, on Bitbucket.")).toBeTruthy();
    // The most likely one is chosen, with what the panel found for it.
    expect((screen.getByRole("radio", { name: /apps\/site/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText("yarn dev, with Node 26, on port 3000")).toBeTruthy();
    expect(screen.queryByLabelText("Command")).toBeNull();
    expect((screen.getByRole("radio", { name: /To a branch of its own/ }) as HTMLInputElement).checked).toBe(
      true,
    );

    fireEvent.click(screen.getByRole("radio", { name: /apps\/docs/ }));
    fireEvent.click(screen.getByRole("button", { name: "Change these settings" }));
    expect((screen.getByLabelText("Folder") as HTMLInputElement).value).toBe("apps/docs");
    expect((screen.getByLabelText("Port") as HTMLInputElement).value).toBe("3100");
    fireEvent.change(screen.getByLabelText("Variables"), {
      target: { value: "API_URL=https://api.example.com" },
    });
    // Its branch goes by the project's name.
    fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "site-docs" } });
    expect((screen.getByLabelText("Name of that branch") as HTMLInputElement).value).toBe("studio/site-docs");
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() =>
      expect(sent(server, "/studio/projects")).toEqual([
        {
          repository: "https://bitbucket.org/team/site",
          branch: "develop",
          name: "site-docs",
          pushTo: "studio/site-docs",
          setup: { ...SITE, directory: "apps/docs", port: 3100 },
          env: "API_URL=https://api.example.com",
        },
      ]),
    );
    await waitFor(() => expect(rendered.location()).toBe("/studio/studio-site/preview"));
  });

  it("asks nothing more of a Vite project on GitHub, which works on its branch as before", async () => {
    const server = installFakeServer(
      base({
        "POST /studio/projects/look": look({
          repository: { host: "github.com", label: "owner/landing", url: "https://github.com/owner/landing" },
          branch: "main",
          name: "landing",
          servers: [{ directory: "", packageName: "landing", framework: "Vite", setup: null }],
        }),
        "POST /studio/projects": detail(),
      }),
    );
    renderApp("/studio");
    await lookAt("owner/landing");

    expect(((await screen.findByRole("radio", { name: /^Vite/ })) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByRole("button", { name: "Change these settings" })).toBeNull();
    expect((screen.getByRole("radio", { name: /Straight to main/ }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() =>
      expect(sent(server, "/studio/projects")).toEqual([
        { repository: "owner/landing", branch: "main", name: "landing", pushTo: null, setup: null, env: "" },
      ]),
    );
  });

  it("asks for a command when it knows none of the servers, and says what is wrong with it", async () => {
    const server = installFakeServer(
      base({
        "POST /studio/projects/look": look({ servers: [] }),
        "POST /studio/projects": withStatus(422, {
          error: {
            code: "studio_setup_folder_missing",
            message: "bitbucket.org/team/site has no folder web on develop.",
            fields: { "setup.directory": "bitbucket.org/team/site has no folder web on develop." },
          },
        }),
      }),
    );
    renderApp("/studio");
    await lookAt("https://bitbucket.org/team/site");

    expect(await screen.findByText(/say which command starts the site/)).toBeTruthy();
    expect((screen.getByRole("radio", { name: /Something else/ }) as HTMLInputElement).checked).toBe(true);
    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "80" } });
    fireEvent.change(screen.getByLabelText("Folder"), { target: { value: "../other" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(await screen.findByText("One line, of at most 500 characters.")).toBeTruthy();
    expect(screen.getByText("A number from 1024 to 65535.")).toBeTruthy();
    expect(screen.getByText("A folder of the repository, such as apps/site.")).toBeTruthy();
    expect(sent(server, "/studio/projects")).toEqual([]);

    fireEvent.change(screen.getByLabelText("Command"), { target: { value: "php -S 0.0.0.0:$PORT" } });
    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "8000" } });
    // As people write a folder's path.
    fireEvent.change(screen.getByLabelText("Folder"), { target: { value: "./web/" } });
    await choose("Version of Node", "Node 22");
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    // The refusal goes to the field it is about.
    const folder = await screen.findByText("The repository has no such folder on this branch.");
    expect(folder.closest("[data-invalid]")?.textContent).toContain("Folder");
    expect(sent(server, "/studio/projects")).toEqual([
      expect.objectContaining({
        setup: {
          directory: "web",
          node: "22",
          install: null,
          command: "php -S 0.0.0.0:$PORT",
          port: 8000,
          host: null,
        },
      }),
    ]);
  });

  it("says what to do with a folder that is there already, next to the project's name", async () => {
    const refused = (params: Record<string, string>) =>
      withStatus(409, {
        error: { code: "studio_folder_on_branch", message: "…", fields: { name: "…" }, params },
      });
    const server = installFakeServer(
      base({
        "POST /studio/projects/look": look(),
        "POST /studio/projects": refused({ branch: "develop", problem: "direct" }),
      }),
    );
    renderApp("/studio");
    await lookAt("https://bitbucket.org/team/site", "develop");
    fireEvent.click(await screen.findByRole("button", { name: "Add" }));

    const said = await screen.findByText(/on develop itself: give the project another name/);
    expect(said.closest("[data-invalid]")?.textContent).toContain("Project name");
    server.set({ "POST /studio/projects": refused({ branch: "studio/old" }) });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(await screen.findByText(/or name studio\/old as its own branch/)).toBeTruthy();
  });

  it("goes back to the address as it was typed, and says why a repository could not be read", async () => {
    const server = installFakeServer(base({ "POST /studio/projects/look": look() }));
    renderApp("/studio");
    await lookAt("https://bitbucket.org/team/site", "develop");
    fireEvent.click(await screen.findByRole("button", { name: "Back" }));

    expect((screen.getByLabelText("Repository") as HTMLInputElement).value).toBe(
      "https://bitbucket.org/team/site",
    );
    expect((screen.getByLabelText("Branch") as HTMLInputElement).value).toBe("develop");
    server.set({
      "POST /studio/projects/look": withStatus(422, {
        error: { code: "studio_repository_unreachable", message: "Bitbucket did not give it." },
      }),
    });
    fireEvent.click(screen.getByRole("button", { name: "Look at it" }));
    expect(await screen.findByText(/then the Git key that opens it, in the Studio's settings/)).toBeTruthy();
  });
});

describe("the Studio's Git keys", () => {
  const key = (overrides: Partial<StudioGithubKey> = {}): StudioGithubKey => ({
    id: "k1",
    host: "bitbucket.org",
    owner: "team/site",
    username: null,
    createdAt: "2026-12-01T10:00:00Z",
    updatedAt: "2026-12-01T10:00:00Z",
    login: null,
    valid: null,
    expiresAt: null,
    checkedAt: null,
    ...overrides,
  });

  it("takes a token of Bitbucket's for one repository, with the day it ends", async () => {
    const server = installFakeServer(base({ "POST /settings/studio/github-keys": key() }));
    renderApp("/settings/server/studio");

    fireEvent.click(await screen.findByRole("button", { name: "Add a key" }));
    await choose("Git host", "Bitbucket");
    expect(screen.getByText(/a token for a whole project or workspace needs Bitbucket Premium/)).toBeTruthy();
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("What it opens"), { target: { value: "team/site" } });
    fireEvent.change(dialog.getByLabelText("Token"), { target: { value: "ATCTT3-sample-token" } });
    fireEvent.change(dialog.getByLabelText("Ends on"), { target: { value: "2027-06-30" } });
    fireEvent.click(dialog.getByRole("button", { name: "Add" }));

    await waitFor(() =>
      expect(server.calls.find((call) => call.method === "POST")?.body).toEqual({
        host: "bitbucket.org",
        owner: "team/site",
        username: null,
        token: "ATCTT3-sample-token",
        expiresAt: "2027-06-30T00:00:00.000Z",
      }),
    );
    expect(screen.queryByText(/ATCTT3/)).toBeNull();
  });

  it("takes one for a server of its own, with the name it goes with, for all its repositories", async () => {
    const server = installFakeServer(
      base({
        "POST /settings/studio/github-keys": key({ host: "git.example.com", owner: "", username: "studio" }),
      }),
    );
    renderApp("/settings/server/studio");

    fireEvent.click(await screen.findByRole("button", { name: "Add a key" }));
    await choose("Git host", "Another server");
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Token"), { target: { value: "sample-token" } });
    fireEvent.click(dialog.getByRole("button", { name: "Add" }));
    expect(await dialog.findByText("The name of a server, such as git.example.com.")).toBeTruthy();
    expect(server.calls.some((call) => call.method === "POST")).toBe(false);

    fireEvent.change(dialog.getByLabelText("Name of the server"), { target: { value: "git.example.com" } });
    fireEvent.change(dialog.getByLabelText("User name"), { target: { value: "studio" } });
    fireEvent.click(dialog.getByRole("button", { name: "Add" }));
    await waitFor(() =>
      expect(server.calls.find((call) => call.method === "POST")?.body).toEqual({
        host: "git.example.com",
        owner: "",
        username: "studio",
        token: "sample-token",
        expiresAt: null,
      }),
    );
  });

  it("asks which repository to try a key on, when its host answers for one at a time", async () => {
    const asked: Array<string | null> = [];
    installFakeServer(
      base({
        "GET /settings/studio/github-keys": {
          keys: [key({ owner: "team", expiresAt: "2027-06-30T00:00:00Z" })],
        },
        "POST /settings/studio/github-keys/k1/check": (_body: unknown, url: URL) => {
          const repository = url.searchParams.get("repository");
          asked.push(repository);
          return repository === null
            ? withStatus(409, {
                error: { code: "studio_key_repository_needed", message: "Name a repository." },
              })
            : {
                ok: true,
                login: null,
                expiresAt: null,
                repositories: null,
                message: null,
                repository,
                write: false,
              };
        },
      }),
    );
    renderApp("/settings/server/studio");

    const row = (await screen.findByText("team")).closest("li") as HTMLElement;
    expect(row.textContent).toContain("Bitbucket");
    expect(row.textContent).toContain("ends on");
    fireEvent.click(within(row).getByRole("button", { name: "Check" }));

    const dialog = within(await screen.findByRole("dialog"));
    const field = dialog.getByLabelText("Repository") as HTMLInputElement;
    expect(field.value).toBe("team/");
    fireEvent.change(field, { target: { value: "team/site" } });
    fireEvent.click(dialog.getByRole("button", { name: "Check" }));

    // It reads, but the Studio needs more: said rather than taken for a success.
    expect(await screen.findByText(/reads team\/site but cannot send it changes/)).toBeTruthy();
    expect(asked).toEqual([null, "team/site"]);
  });
});

describe("a project that runs its own development server", () => {
  it("changes what its preview runs, for an administrator", async () => {
    const server = installFakeServer(
      base({ [`PUT ${APP}/setup`]: detail({ setup: { ...SITE, command: "yarn dev:all" } }) }),
    );
    renderApp("/studio/studio-site/preview");

    fireEvent.click(await screen.findByRole("button", { name: "What the preview runs" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect((dialog.getByLabelText("Folder") as HTMLInputElement).value).toBe("apps/site");
    fireEvent.change(dialog.getByLabelText("Command"), { target: { value: "yarn dev:all" } });
    fireEvent.change(dialog.getByLabelText("Name of the site"), { target: { value: "www.example.com" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save and start again" }));

    await waitFor(() =>
      expect(server.calls.find((call) => call.method === "PUT")?.body).toEqual({
        setup: { ...SITE, command: "yarn dev:all", host: "www.example.com" },
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("says which of its settings is refused, next to it", async () => {
    installFakeServer(
      base({
        [`PUT ${APP}/setup`]: withStatus(409, {
          error: {
            code: "studio_port_taken",
            message: "The preview answers on 3000.",
            fields: { "setup.port": "The preview answers on 3000." },
          },
        }),
      }),
    );
    renderApp("/studio/studio-site/preview");

    fireEvent.click(await screen.findByRole("button", { name: "What the preview runs" }));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Save and start again" }));
    const refusal = await dialog.findByText(/answers on that port already/);
    expect(refusal.closest("[data-invalid]")?.textContent).toContain("Port");
  });

  it("leaves that to administrators, and has nothing to set for the Studio's own Vite", async () => {
    installFakeServer(
      base({ "GET /auth/session": { ...SIGNED_IN, user: { ...SIGNED_IN.user, role: "member" } } }),
    );
    const member = renderApp("/studio/studio-site/preview");
    // Whoever works on the project asks for its branch to be merged.
    const merge = await screen.findByRole("link", {
      name: "Ask for studio/site to be merged, on Bitbucket",
    });
    expect(merge.getAttribute("href")).toBe(
      "https://bitbucket.org/team/site/pull-requests/new?source=studio%2Fsite&t=1",
    );
    expect(screen.queryByRole("button", { name: "What the preview runs" })).toBeNull();
    member.unmount();
    resetApp();

    installFakeServer(base({ [`GET ${APP}`]: detail({ setup: null, repository: null }) }));
    renderApp("/studio/studio-site/preview");
    expect(await screen.findByRole("button", { name: /Bring in the changes on GitHub/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "What the preview runs" })).toBeNull();
    expect(screen.queryByRole("link", { name: /to be merged/ })).toBeNull();
  });

  it("says where its changes come from by its host's name", async () => {
    installFakeServer(
      base({
        [`POST ${APP}/sync`]: {
          state: "updated",
          branch: "studio/site",
          pulled: 2,
          behind: 0,
          ahead: 0,
          changed: 0,
          blocking: [],
          previewRestarted: false,
          reason: null,
        },
      }),
    );
    renderApp("/studio/studio-site/preview");
    expect(await screen.findByText("2 changes brought in from Bitbucket (studio/site).")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Bring in the changes on Bitbucket" })).toBeTruthy();
  });
});
