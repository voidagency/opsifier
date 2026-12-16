// @vitest-environment jsdom
import "../../../../testing/browser-stubs";
import {
  type ActionEntry,
  actionsTopic,
  type BoxRepository,
  type BoxRepositoryAccess,
  type BoxRepositoryLink,
  type BoxRepositoryStatus,
  type BoxWorkingCopy,
  type CallerProjectRole,
  type DependencyUpdate,
  type RepositoryChange,
  type ServiceDetail,
} from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeRoute,
  installFakeServer,
  renderApp,
  resetApp,
  SIGNED_IN,
  withStatus,
} from "../../../../testing/appHarness";

afterEach(resetApp);

const SERVICE = "/projects/shop/services/dev";
const PATH = `${SERVICE}/box/repository`;
const PAGE = "/projects/shop/box/dev/repository";
const HEAD = "5b9e31c000000000000000000000000000000000";
const NEXT = "77aa00b000000000000000000000000000000000";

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

const SSH: BoxRepositoryLink = {
  url: "git@git.example.com:team/site.git",
  folder: ".",
  transport: "ssh",
  sshKey: {
    publicKey: "ssh-ed25519 AAAAmadeup opsifier-shop-dev",
    fingerprint: "SHA256:madeup",
    createdAt: "2026-12-10T10:00:00.000Z",
  },
  token: null,
};
const HTTPS: BoxRepositoryLink = {
  url: "https://git.example.com/team/site.git",
  folder: ".",
  transport: "https",
  sshKey: null,
  token: { username: "robot", savedAt: "2026-12-10T10:00:00.000Z" },
};

const settings = (
  link: BoxRepositoryLink | null,
  unavailable: BoxRepository["unavailable"] = null,
): BoxRepository => ({ unavailable, link, simulated: false });

const copy = (overrides: Partial<BoxWorkingCopy> = {}): BoxWorkingCopy => ({
  branch: "main",
  head: HEAD,
  follows: "main",
  ahead: 0,
  behind: 0,
  operation: null,
  origin: "git.example.com/team/site",
  matchesLink: true,
  changes: [],
  changesOmitted: 0,
  commits: [],
  commitsOmitted: 0,
  branches: [
    { name: "main", local: true, remote: true },
    { name: "develop", local: false, remote: true },
    { name: "draft", local: true, remote: false },
  ],
  identity: null,
  ...overrides,
});

const status = (workingCopy: BoxWorkingCopy, folder = "."): BoxRepositoryStatus => ({
  folder,
  workingCopy,
  problem: null,
});
const NO_REPOSITORY: BoxRepositoryStatus = {
  folder: ".",
  workingCopy: null,
  problem: { code: "no_repository", detail: "" },
};

const change = (path: string, overrides: Partial<RepositoryChange> = {}): RepositoryChange => ({
  path,
  kind: "modified",
  committable: true,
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
  [`GET ${SERVICE}/box/dependencies`]: { unavailable: null, report: null, lastUpdate: null },
  ...extra,
});

const asMember = (role: CallerProjectRole): FakeRoute => ({
  "GET /auth/session": { ...SIGNED_IN, user: { ...SIGNED_IN.user, role: "member", hostAdmin: false } },
  "GET /auth/identity": {
    user: { id: "u1", email: "member@example.com", role: "member" },
    credential: { kind: "session" },
    projects: [{ name: "shop", role }],
    allProjects: null,
    operations: [],
  },
});

/** A button that says why it can't be used stays reachable, so it isn't `disabled`. */
const isOff = (button: HTMLElement) => button.getAttribute("aria-disabled") === "true";
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const type = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const bodyOf = (server: ReturnType<typeof installFakeServer>, method: string, path: string) =>
  server.calls.find((call) => call.method === method && call.path === path)?.body;

describe("the repository a box is linked to", () => {
  it("is linked from an address as it was pasted, then asks for what opens it", async () => {
    const unsigned = { ...HTTPS, token: null };
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: settings(null),
        [`GET ${PATH}/status`]: NO_REPOSITORY,
        [`PUT ${PATH}`]: settings(unsigned),
      }),
    );
    renderApp(PAGE);

    fireEvent.click(await screen.findByRole("button", { name: "Link the repository" }));
    expect(await screen.findByText("Enter the repository's address")).toBeTruthy();
    expect(bodyOf(server, "PUT", PATH)).toBeUndefined();

    type("Address", "git clone https://sam@git.example.com/team/site.git");
    fireEvent.click(button("Link the repository"));
    expect(await screen.findByText("Repository linked")).toBeTruthy();
    expect(bodyOf(server, "PUT", PATH)).toEqual({
      url: "https://git.example.com/team/site.git",
      folder: ".",
    });

    // Over HTTPS, a token. And there is nothing in the workspace yet, so it can be cloned.
    expect(await screen.findByLabelText("Token")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Clone the repository into the box" })).toBeTruthy();
  });

  it("gets an SSH key, says where to put it, and what it opens", async () => {
    const github = { ...SSH, url: "git@github.com:team/site.git" };
    const access = (found: Partial<BoxRepositoryAccess>): BoxRepositoryAccess => ({
      read: true,
      write: true,
      detail: "",
      defaultBranch: "main",
      branches: ["main"],
      ...found,
    });
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: settings({ ...github, sshKey: null }),
        [`GET ${PATH}/status`]: NO_REPOSITORY,
        [`POST ${PATH}/ssh-key`]: settings(github),
        [`POST ${PATH}/test`]: access({ read: false, write: null, detail: "Permission denied (publickey)." }),
      }),
    );
    renderApp(PAGE);

    // Without a key there is nothing to clone with.
    expect(isOff(await screen.findByRole("button", { name: "Clone" }))).toBe(true);
    fireEvent.click(button("Generate an SSH key"));

    expect(await screen.findByText(github.sshKey?.publicKey ?? "")).toBeTruthy();
    expect(screen.getByText(/On GitHub.*Allow write access/)).toBeTruthy();
    expect(isOff(button("Clone"))).toBe(false);

    fireEvent.click(button("Test the connection"));
    expect(await screen.findByText("Can't connect")).toBeTruthy();
    expect(screen.getByText("Permission denied (publickey).")).toBeTruthy();

    server.set({ [`POST ${PATH}/test`]: access({ write: false, detail: "The key is read only." }) });
    fireEvent.click(button("Test the connection"));
    expect(await screen.findByText("Read only")).toBeTruthy();
    expect(screen.getByText("The key is read only.")).toBeTruthy();

    server.set({ [`POST ${PATH}/test`]: access({}) });
    fireEvent.click(button("Test the connection"));
    expect(await screen.findByText(/^Connected/)).toBeTruthy();
    // The branches it found are those the form can offer, and the default one has a name now.
    expect(screen.getByText("Leave it empty for main, the repository's default branch.")).toBeTruthy();
  });

  it("takes a token, and never shows it again", async () => {
    const github = { ...HTTPS, url: "https://github.com/team/site.git" };
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: settings({ ...github, token: null }),
        [`GET ${PATH}/status`]: status(copy({ origin: "github.com/team/site" })),
        [`PUT ${PATH}/token`]: settings({
          ...github,
          token: { username: "x-access-token", savedAt: "2026-12-15T10:00:00.000Z" },
        }),
      }),
    );
    renderApp(PAGE);

    const username = (await screen.findByLabelText("User name")) as HTMLInputElement;
    expect(username.value).toBe("x-access-token");
    type("Token", "made up");
    fireEvent.click(button("Save the token"));
    expect(await screen.findByText("A token has no spaces")).toBeTruthy();
    expect(bodyOf(server, "PUT", `${PATH}/token`)).toBeUndefined();

    type("Token", "made-up");
    fireEvent.click(button("Save the token"));
    expect(await screen.findByText("Token saved")).toBeTruthy();
    expect(bodyOf(server, "PUT", `${PATH}/token`)).toEqual({ username: "x-access-token", token: "made-up" });
    expect(screen.queryByLabelText("Token")).toBeNull();
    expect(button("Replace the token")).toBeTruthy();
  });

  it("is let go after a confirmation", async () => {
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: settings(SSH),
        [`GET ${PATH}/status`]: status(copy()),
        [`DELETE ${PATH}`]: settings(null),
      }),
    );
    renderApp(PAGE);

    fireEvent.click(await screen.findByRole("button", { name: "Unlink" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Unlink this repository?" }));
    expect(bodyOf(server, "DELETE", PATH)).toBeUndefined();
    server.set({
      [`GET ${PATH}`]: settings(null),
      [`GET ${PATH}/status`]: status(copy({ matchesLink: null })),
    });
    fireEvent.click(dialog.getByRole("button", { name: "Unlink" }));

    expect(await screen.findByText("Repository unlinked")).toBeTruthy();
    expect(await screen.findByText("This box isn't linked to a repository")).toBeTruthy();
    expect(screen.getByText(/This folder comes from git.example.com\/team\/site/)).toBeTruthy();
    // With no repository to send them to, there are no commits to push.
    expect(screen.queryByRole("heading", { name: "Commits to push" })).toBeNull();
  });

  it("keeps what is being typed when the box answers", async () => {
    let answer: (found: BoxRepositoryStatus) => void = () => {};
    installFakeServer(
      base({
        [`GET ${PATH}`]: settings(SSH),
        [`GET ${PATH}/status`]: () =>
          new Promise<BoxRepositoryStatus>((resolve) => {
            answer = resolve;
          }),
      }),
    );
    renderApp(PAGE);

    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    type("Folder", "site");
    answer(status(copy()));
    expect(await screen.findByRole("heading", { name: "Changes" })).toBeTruthy();
    expect((screen.getByLabelText("Folder") as HTMLInputElement).value).toBe("site");
  });

  it("can be seen and tested by an operator, not changed", async () => {
    installFakeServer(
      base({
        ...asMember("operator"),
        [`GET ${PATH}`]: settings({ ...HTTPS, token: null }),
        [`GET ${PATH}/status`]: status(copy({ changes: [change("composer.lock")] })),
      }),
    );
    renderApp(PAGE);

    expect(await screen.findByText(/^No token is saved\. An administrator or a maintainer/)).toBeTruthy();
    expect(screen.queryByLabelText("Token")).toBeNull();
    expect(isOff(button("Edit"))).toBe(true);
    expect(isOff(button("Unlink"))).toBe(true);
    expect(isOff(button("Test without a token"))).toBe(false);
    // The work itself is theirs to do.
    fireEvent.click(await screen.findByRole("checkbox", { name: "Put composer.lock in the commit" }));
    expect(isOff(button("Commit 1 file"))).toBe(false);
  });

  it("is for those who work in the box", async () => {
    installFakeServer(
      base({
        ...asMember("viewer"),
        [`GET ${PATH}`]: withStatus(403, { error: { code: "forbidden", message: "Forbidden." } }),
      }),
    );
    renderApp(PAGE);

    expect(await screen.findByText("For the project's operators")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("can be set up before the box runs", async () => {
    const server = installFakeServer(base({ [`GET ${PATH}`]: settings(SSH, "not_running") }));
    renderApp(PAGE);

    expect(await screen.findByText("This box is stopped")).toBeTruthy();
    expect(screen.getByText(SSH.url)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Changes" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Clone" })).toBeNull();
    // Nothing is asked of a box that can't answer.
    expect(server.calls.some((call) => call.path === `${PATH}/status`)).toBe(false);
  });
});

describe("cloning into the box", () => {
  const clone = (overrides: Partial<ActionEntry> = {}) => action("box.repository-clone", overrides);

  it("stops on files that are there, and replaces them when asked to", async () => {
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: settings(SSH),
        [`GET ${PATH}/status`]: NO_REPOSITORY,
        [`POST ${PATH}/clone`]: clone(),
        "GET /actions/a1": underWay(clone({ status: "running" })),
      }),
    );
    const app = renderApp(PAGE);

    fireEvent.click(await screen.findByRole("button", { name: "Clone" }));
    expect(await screen.findByRole("region", { name: "Cloning the repository" })).toBeTruthy();
    expect(bodyOf(server, "POST", `${PATH}/clone`)).toEqual({ branch: null, replace: false });

    app.emit(
      actionsTopic,
      clone({
        status: "failed",
        error: "The workspace already has composer.json, which the repository has too.",
      }),
    );
    expect(await screen.findByText("The clone didn't go through")).toBeTruthy();
    expect(screen.getByText(/already has composer\.json/)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Cloning the repository" })).toBeNull();

    server.calls.length = 0;
    server.set({
      [`POST ${PATH}/clone`]: clone({ id: "a2" }),
      "GET /actions/a2": underWay(clone({ id: "a2" })),
    });
    fireEvent.click(screen.getByRole("checkbox", { name: /Replace files/ }));
    type(/^Branch/, "develop");
    fireEvent.click(button("Clone"));
    await waitFor(() =>
      expect(bodyOf(server, "POST", `${PATH}/clone`)).toEqual({ branch: "develop", replace: true }),
    );
    // What went wrong before isn't what is going on now.
    expect(screen.queryByText("The clone didn't go through")).toBeNull();

    server.set({ [`GET ${PATH}/status`]: status(copy({ branch: "develop", follows: "develop" })) });
    app.emit(actionsTopic, clone({ id: "a2", status: "succeeded" }));
    expect(await screen.findByText("Repository cloned")).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "Changes" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Clone" })).toBeNull();
  });
});

describe("what changed in the box", () => {
  const CHANGES = [
    change("composer.lock"),
    change("web/new.css", { kind: "added" }),
    change("web/broken.php", { kind: "conflicted", committable: false }),
    change("vendor/lib", { kind: "nested", committable: false }),
  ];

  it("shows the lines of a file, read when they are asked for", async () => {
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: settings(SSH),
        [`GET ${PATH}/status`]: status(copy({ changes: CHANGES })),
        [`GET ${PATH}/diff`]: (_: unknown, url: URL) => ({
          path: url.searchParams.get("path"),
          kind: "modified",
          binary: false,
          truncated: true,
          text: '--- a/composer.lock\n+++ b/composer.lock\n@@ -1 +1 @@\n-"3.1.0"\n+"3.2.0"\n',
        }),
      }),
    );
    renderApp(PAGE);

    expect(await screen.findByText("4 changed files")).toBeTruthy();
    expect(server.calls.some((call) => call.path === `${PATH}/diff`)).toBe(false);
    fireEvent.click(button("What changed in composer.lock"));

    const lines = within(await screen.findByRole("region", { name: "Changed lines of composer.lock" }));
    expect(lines.getByText('-"3.1.0"')).toBeTruthy();
    expect(lines.getByText('+"3.2.0"')).toBeTruthy();
    expect(lines.queryByText(/^---/)).toBeNull();
    expect(screen.getByText("Only the start is shown. Read the rest in the console.")).toBeTruthy();
    // A repository in the repository has no lines of its own to show.
    expect(screen.queryByRole("button", { name: "What changed in vendor/lib" })).toBeNull();

    fireEvent.click(button("What changed in composer.lock"));
    expect(screen.queryByRole("region", { name: "Changed lines of composer.lock" })).toBeNull();
  });

  it("makes a commit of the files that were ticked, and remembers who signs", async () => {
    const commit = (overrides: Partial<ActionEntry> = {}) => action("box.repository-commit", overrides);
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: settings(SSH),
        [`GET ${PATH}/status`]: status(copy({ changes: CHANGES })),
        [`POST ${PATH}/commit`]: commit(),
        "GET /actions/a1": underWay(commit({ status: "running" })),
      }),
    );
    const app = renderApp(PAGE);

    await screen.findByText("4 changed files");
    expect(isOff(button("Commit"))).toBe(true);
    const tick = (path: string) =>
      screen.getByRole("checkbox", { name: `Put ${path} in the commit` }) as HTMLInputElement;
    // What has to be sorted out in the console first can't be ticked.
    expect(tick("web/broken.php").disabled).toBe(true);
    expect(screen.getByText("Sort this conflict out in the console first.")).toBeTruthy();
    fireEvent.click(button("Tick all"));
    expect(tick("web/broken.php").checked).toBe(false);
    fireEvent.click(tick("web/new.css"));

    fireEvent.click(button("Commit 1 file"));
    const dialog = within(await screen.findByRole("dialog", { name: "Commit 1 file to main" }));
    const field = (name: string) => dialog.getByRole("textbox", { name }) as HTMLInputElement;
    expect(field("Author's email").value).toBe("admin@example.com");
    fireEvent.click(dialog.getByRole("button", { name: "Commit" }));
    expect(await dialog.findByText("Say what this commit changes")).toBeTruthy();
    expect(dialog.getByText("Enter a name")).toBeTruthy();

    fireEvent.change(field("Message"), { target: { value: "Update the packages" } });
    fireEvent.change(field("Author"), { target: { value: " Sam Example " } });
    fireEvent.click(dialog.getByRole("button", { name: "Commit" }));
    await waitFor(() =>
      expect(bodyOf(server, "POST", `${PATH}/commit`)).toEqual({
        paths: ["composer.lock"],
        message: "Update the packages",
        author: { name: "Sam Example", email: "admin@example.com" },
        branch: "main",
        head: HEAD,
      }),
    );

    server.set({
      [`GET ${PATH}/status`]: status(
        copy({
          head: NEXT,
          ahead: 1,
          changes: CHANGES.slice(1),
          commits: [
            {
              sha: NEXT,
              subject: "Update the packages",
              author: "Sam Example",
              committedAt: "2026-12-15T10:00:00.000Z",
            },
          ],
        }),
      ),
    });
    app.emit(actionsTopic, commit({ status: "succeeded" }));
    expect(await screen.findByText("Committed")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByText("1 commit isn't on the repository yet.")).toBeTruthy();
    expect(screen.getByText("3 changed files")).toBeTruthy();

    // The next one is signed the same way.
    fireEvent.click(screen.getByRole("checkbox", { name: "Put web/new.css in the commit" }));
    fireEvent.click(button("Commit 1 file"));
    const again = within(await screen.findByRole("dialog"));
    expect((again.getByRole("textbox", { name: "Author" }) as HTMLInputElement).value).toBe("Sam Example");
  });

  it("keeps the message of a commit that was refused, with the reason", async () => {
    const commit = (overrides: Partial<ActionEntry> = {}) => action("box.repository-commit", overrides);
    installFakeServer(
      base({
        [`GET ${PATH}`]: settings(SSH),
        [`GET ${PATH}/status`]: status(
          copy({ changes: [change("a.txt")], identity: { name: "Box Person", email: "box@example.com" } }),
        ),
        [`POST ${PATH}/commit`]: commit(),
        "GET /actions/a1": underWay(commit({ status: "running" })),
      }),
    );
    const app = renderApp(PAGE);

    fireEvent.click(await screen.findByRole("checkbox", { name: "Put a.txt in the commit" }));
    fireEvent.click(button("Commit 1 file"));
    const dialog = within(await screen.findByRole("dialog"));
    const message = dialog.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
    // Git already knows who works in this box.
    expect((dialog.getByRole("textbox", { name: "Author" }) as HTMLInputElement).value).toBe("Box Person");
    fireEvent.change(message, { target: { value: "Change a" } });
    fireEvent.click(dialog.getByRole("button", { name: "Commit" }));
    await waitFor(() => expect(screen.getByText("Committing")).toBeTruthy());
    app.emit(actionsTopic, commit({ status: "failed", error: "The branch isn't where it was." }));

    expect(await dialog.findByText("The commit didn't go through")).toBeTruthy();
    expect(dialog.getByText("The branch isn't where it was.")).toBeTruthy();
    expect(message.value).toBe("Change a");
  });

  it("commits what was chosen, even if the box moved on while the message was written", async () => {
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: settings(SSH),
        [`GET ${PATH}/status`]: status(copy({ changes: [change("a.txt"), change("b.txt")] })),
        [`POST ${PATH}/commit`]: withStatus(409, {
          error: { code: "conflict", message: "The branch isn't where it was." },
        }),
      }),
    );
    const app = renderApp(PAGE);

    fireEvent.click(await screen.findByRole("checkbox", { name: "Put a.txt in the commit" }));
    fireEvent.click(button("Commit 1 file"));
    const dialog = within(await screen.findByRole("dialog"));
    server.set({ [`GET ${PATH}/status`]: status(copy({ head: NEXT, changes: [change("b.txt")] })) });
    await app.queryClient.invalidateQueries();
    expect(screen.getByRole("dialog", { name: "Commit 1 file to main" })).toBeTruthy();

    fireEvent.change(dialog.getByRole("textbox", { name: "Message" }), { target: { value: "Change a" } });
    fireEvent.change(dialog.getByRole("textbox", { name: "Author" }), { target: { value: "Sam" } });
    fireEvent.click(dialog.getByRole("button", { name: "Commit" }));
    expect(await dialog.findByText("The branch isn't where it was.")).toBeTruthy();
    expect(bodyOf(server, "POST", `${PATH}/commit`)).toMatchObject({ paths: ["a.txt"], head: HEAD });
  });

  it("takes the message from the last update of packages when its lock file is ticked", async () => {
    const lastUpdate: DependencyUpdate = {
      actionId: "u1",
      finishedAt: "2026-12-15T09:00:00.000Z",
      folder: ".",
      manager: "composer",
      results: [
        {
          name: "example/mail",
          from: "1.0.0",
          wanted: "1.1.0",
          to: "1.1.0",
          outcome: "updated",
          reason: null,
          brokenPatches: [],
        },
        {
          name: "example/yaml",
          from: "4.1.0",
          wanted: "4.1.3",
          to: "4.1.3",
          outcome: "updated",
          reason: null,
          brokenPatches: [],
        },
        {
          name: "example/held",
          from: "2.0.0",
          wanted: "2.1.0",
          to: "2.0.0",
          outcome: "failed",
          reason: "No.",
          brokenPatches: [],
        },
      ],
    };
    installFakeServer(
      base({
        [`GET ${PATH}`]: settings(SSH),
        [`GET ${PATH}/status`]: status(copy({ changes: CHANGES })),
        [`GET ${SERVICE}/box/dependencies`]: { unavailable: null, report: null, lastUpdate },
      }),
    );
    renderApp(PAGE);

    fireEvent.click(await screen.findByRole("checkbox", { name: "Put web/new.css in the commit" }));
    fireEvent.click(button("Commit 1 file"));
    await screen.findByRole("dialog");
    expect(screen.queryByRole("button", { name: /^Use the package update/ })).toBeNull();
    fireEvent.click(button("Cancel"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getByRole("checkbox", { name: "Put composer.lock in the commit" }));
    fireEvent.click(button("Commit 2 files"));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.click(await dialog.findByRole("button", { name: /^Use the package update/ }));
    expect((dialog.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement).value).toBe(
      "Update 2 packages\n\n- example/mail 1.0.0 -> 1.1.0\n- example/yaml 4.1.0 -> 4.1.3",
    );
  });

  it("shows a long list by parts, and finds a file in it", async () => {
    const many = Array.from({ length: 130 }, (_, index) => change(`src/file-${index}.ts`));
    installFakeServer(
      base({
        [`GET ${PATH}`]: settings(SSH),
        [`GET ${PATH}/status`]: status(copy({ changes: many, changesOmitted: 5 })),
      }),
    );
    renderApp(PAGE);

    expect(await screen.findByText("135 changed files")).toBeTruthy();
    expect(screen.getByText(/Only the first 130 files are listed: 5 more aren't/)).toBeTruthy();
    const boxes = () => screen.getAllByRole("checkbox", { name: /in the commit$/ });
    expect(boxes()).toHaveLength(100);
    fireEvent.click(button("Show 30 more files"));
    expect(boxes()).toHaveLength(130);

    const search = screen.getByRole("searchbox", { name: "Filter the files" });
    fireEvent.change(search, { target: { value: "file-12" } });
    // 12 itself, then 120 to 129.
    expect(boxes()).toHaveLength(11);
    fireEvent.click(button("Tick all"));
    fireEvent.change(search, { target: { value: "" } });
    expect(button("Commit 11 files")).toBeTruthy();
    fireEvent.change(search, { target: { value: "nothing-like-it" } });
    expect(screen.getByText("No file matches.")).toBeTruthy();
  });

  it("is left alone while something started in the console isn't finished", async () => {
    installFakeServer(
      base({
        [`GET ${PATH}`]: settings(SSH),
        [`GET ${PATH}/status`]: status(copy({ operation: "merge", changes: [change("a.txt")], ahead: 1 })),
      }),
    );
    renderApp(PAGE);

    expect(await screen.findByText("A merge isn't finished")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "Put a.txt in the commit" }));
    for (const name of ["Pull", "Switch branch", "Commit 1 file", "Push"]) {
      expect(isOff(button(name))).toBe(true);
    }
  });
});

describe("exchanging commits with the repository", () => {
  const push = (overrides: Partial<ActionEntry> = {}) => action("box.repository-push", overrides);
  const WAITING = [
    { sha: NEXT, subject: "Update the packages", author: "Sam", committedAt: "2026-12-15T10:00:00.000Z" },
  ];

  it("pushes the commits that were shown, to this branch or another", async () => {
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: settings(SSH),
        [`GET ${PATH}/status`]: status(copy({ head: NEXT, ahead: 1, commits: WAITING })),
        [`POST ${PATH}/push`]: push(),
        "GET /actions/a1": underWay(push({ status: "running" })),
      }),
    );
    const app = renderApp(PAGE);

    const target = (await screen.findByLabelText("To the branch")) as HTMLInputElement;
    expect(target.value).toBe("main");
    expect(screen.getByText("The repository has this branch: your commits are added to it.")).toBeTruthy();
    fireEvent.change(target, { target: { value: "not a branch" } });
    fireEvent.click(button("Push"));
    expect(await screen.findByText(/^Use letters, numbers/)).toBeTruthy();
    expect(bodyOf(server, "POST", `${PATH}/push`)).toBeUndefined();

    fireEvent.change(target, { target: { value: "updates/december" } });
    expect(screen.getByText("The repository doesn't have this branch yet: it will be created.")).toBeTruthy();
    fireEvent.click(button("Push"));
    await waitFor(() =>
      expect(bodyOf(server, "POST", `${PATH}/push`)).toEqual({ to: "updates/december", commit: NEXT }),
    );

    // On the repository now, but not on the branch this one is compared with.
    server.set({ [`GET ${PATH}/status`]: status(copy({ head: NEXT, ahead: 1 })) });
    app.emit(actionsTopic, push({ status: "succeeded" }));
    expect(await screen.findByText("Pushed to updates/december")).toBeTruthy();
    expect(
      await screen.findByText(
        "1 commit is already on another branch of the repository, but not on this one.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("1 commit to push")).toBeTruthy();
  });

  it("tells the commits that are new from those that another branch brought, as after a merge", async () => {
    installFakeServer(
      base({
        [`GET ${PATH}`]: settings(SSH),
        [`GET ${PATH}/status`]: status(copy({ head: NEXT, ahead: 4, commits: WAITING })),
      }),
    );
    renderApp(PAGE);

    expect(await screen.findByText("4 commits to push")).toBeTruthy();
    expect(
      screen.getByText(
        "1 commit isn't on the repository yet. 3 commits are already on another branch of the repository, but not on this one.",
      ),
    ).toBeTruthy();
  });

  it("says why the repository refused them, with the output at hand", async () => {
    installFakeServer(
      base({
        [`GET ${PATH}`]: settings(HTTPS),
        [`GET ${PATH}/status`]: status(copy({ head: NEXT, ahead: 1, commits: WAITING })),
        [`POST ${PATH}/push`]: push(),
        "GET /actions/a1": { ...underWay(push({ status: "failed" })), log: "remote: main is protected\n" },
      }),
    );
    renderApp(PAGE);

    fireEvent.click(await screen.findByRole("button", { name: "Push" }));
    expect(await screen.findByText("The push didn't go through")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show the output" }));
    expect(await screen.findByText("remote: main is protected")).toBeTruthy();
  });

  it("asks to pull first when the repository is ahead", async () => {
    const pull = (overrides: Partial<ActionEntry> = {}) => action("box.repository-pull", overrides);
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: settings(SSH),
        [`GET ${PATH}/status`]: status(copy({ head: NEXT, ahead: 1, behind: 2, commits: WAITING })),
        [`POST ${PATH}/pull`]: pull(),
        "GET /actions/a1": underWay(pull({ status: "running" })),
      }),
    );
    const app = renderApp(PAGE);

    expect(await screen.findByText(/The repository has 2 commits this box doesn't have/)).toBeTruthy();
    expect(screen.getByText("1 commit to push · 2 commits to pull")).toBeTruthy();
    expect(isOff(button("Push"))).toBe(true);
    type("To the branch", "updates/december");
    expect(isOff(button("Push"))).toBe(false);

    fireEvent.click(button("Pull"));
    expect(await screen.findByText("Pulling")).toBeTruthy();
    expect(isOff(button("Push"))).toBe(true);
    server.set({ [`GET ${PATH}/status`]: status(copy()) });
    app.emit(actionsTopic, pull({ status: "succeeded" }));
    expect(await screen.findByText("Pulled the latest from the repository")).toBeTruthy();
    expect(await screen.findByText("Nothing to push")).toBeTruthy();
  });

  it("waits for a token to push over HTTPS, and for the right repository", async () => {
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: settings({ ...HTTPS, token: null }),
        [`GET ${PATH}/status`]: status(copy({ head: NEXT, ahead: 1, commits: WAITING })),
      }),
    );
    const first = renderApp(PAGE);
    expect(isOff(await screen.findByRole("button", { name: "Push" }))).toBe(true);
    // A public repository can be read by anyone.
    expect(isOff(button("Pull"))).toBe(false);
    first.unmount();

    server.set({
      [`GET ${PATH}`]: settings(HTTPS),
      [`GET ${PATH}/status`]: status(copy({ origin: "git.example.com/team/other", matchesLink: false })),
    });
    renderApp(PAGE);
    expect(await screen.findByText("This folder comes from another repository")).toBeTruthy();
    expect(screen.getByText(/It comes from git.example.com\/team\/other/)).toBeTruthy();
    expect(isOff(button("Pull"))).toBe(true);
    expect(screen.queryByRole("heading", { name: "Commits to push" })).toBeNull();
  });
});

describe("the branch of the box", () => {
  const change_ = (overrides: Partial<ActionEntry> = {}) => action("box.repository-switch", overrides);

  it("is one that is known, or a new one", async () => {
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: settings(SSH),
        [`GET ${PATH}/status`]: status(copy({ changes: [change("a.txt")] })),
        [`POST ${PATH}/branch`]: change_(),
        "GET /actions/a1": underWay(change_({ status: "running" })),
      }),
    );
    const app = renderApp(PAGE);

    fireEvent.click(await screen.findByRole("button", { name: "Switch branch" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Switch branch" }));
    const name = dialog.getByRole("textbox", { name: "Branch" }) as HTMLInputElement;
    const known = () => within(dialog.getByRole("list", { name: "Known branches" })).getAllByRole("button");
    expect(known().map((one) => one.textContent)).toEqual([
      "developOn the repository only",
      "draftIn the box only",
    ]);
    expect(dialog.getByText(/^1 change without a commit comes along/)).toBeTruthy();

    fireEvent.change(name, { target: { value: "main" } });
    fireEvent.click(dialog.getByRole("button", { name: "Switch branch" }));
    expect(await dialog.findByText("You are already on this branch")).toBeTruthy();

    // Typing narrows the list, and a name that isn't in it is a new branch.
    fireEvent.change(name, { target: { value: "dev" } });
    expect(known()).toHaveLength(1);
    expect(dialog.getByRole("button", { name: "Create the branch" })).toBeTruthy();
    fireEvent.click(known()[0] as HTMLElement);
    expect(name.value).toBe("develop");
    expect(known()).toHaveLength(2);

    fireEvent.click(dialog.getByRole("button", { name: "Switch branch" }));
    await waitFor(() =>
      expect(bodyOf(server, "POST", `${PATH}/branch`)).toEqual({ name: "develop", create: false }),
    );
    app.emit(actionsTopic, change_({ status: "failed", error: "a.txt is in the way." }));
    expect(await dialog.findByText("a.txt is in the way.")).toBeTruthy();

    server.calls.length = 0;
    server.set({
      [`POST ${PATH}/branch`]: change_({ id: "a2" }),
      "GET /actions/a2": underWay(change_({ id: "a2", status: "running" })),
      [`GET ${PATH}/status`]: status(copy({ branch: "updates/december", follows: null })),
    });
    fireEvent.change(name, { target: { value: "updates/december" } });
    fireEvent.click(dialog.getByRole("button", { name: "Create the branch" }));
    await waitFor(() =>
      expect(bodyOf(server, "POST", `${PATH}/branch`)).toEqual({ name: "updates/december", create: true }),
    );
    app.emit(actionsTopic, change_({ id: "a2", status: "succeeded" }));
    expect(await screen.findByText("You are on updates/december")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByText("Branch not on the repository")).toBeTruthy();
    // The branch itself is what is left to push.
    expect(screen.getByText(/the repository has no branch by this name yet/)).toBeTruthy();
    expect(button("Push")).toBeTruthy();
  });
});
