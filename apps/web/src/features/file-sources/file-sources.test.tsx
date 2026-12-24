// @vitest-environment jsdom
import "../../testing/browser-stubs";
import {
  type ActionEntry,
  actionsTopic,
  type FileComparison,
  type FileCopy,
  type FileSource,
  type FileSourceList,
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
} from "../../testing/appHarness";

afterEach(resetApp);

const SERVICE = "/projects/shop/services/web";
const PATH = `${SERVICE}/file-sources`;
const PAGE = "/projects/shop/app/web/storage";
const LINE = 'no-pty,command="a reading command" ssh-ed25519 AAAAexample opsifier shop/web';

const service: ServiceDetail = {
  projectName: "shop",
  name: "web",
  type: "app",
  status: "running",
  replicas: { running: 1, desired: 1 },
  activeAction: null,
  runtimeUncertain: null,
  wake: ["succeeded"],
  lastDeployedAt: "2026-12-08T10:00:00.000Z",
  createdAt: "2026-12-01T10:00:00.000Z",
  source: { type: "image", image: "nginx:1.29", username: null, hasPassword: false },
  notes: "",
  notesHidden: false,
  stopped: false,
  primaryUrl: null,
  pendingChanges: false,
  answering: null,
};

const comparison = (overrides: Partial<FileComparison> = {}): FileComparison => ({
  comparedAt: "2026-12-20T10:00:00.000Z",
  sourceFiles: 1210,
  sourceBytes: 734_003_200,
  localFiles: 40,
  newFiles: 1200,
  changedFiles: 3,
  extraFiles: 7,
  copyBytes: 5_242_880,
  leftOut: 2,
  problems: [],
  examples: [
    { change: "new", path: "2026-12/brochure.pdf" },
    { change: "extra", path: "old/banner.jpg" },
  ],
  ...overrides,
});

const copied = (overrides: Partial<FileCopy> = {}): FileCopy => ({
  actionId: "c1",
  finishedAt: "2026-12-20T11:00:00.000Z",
  outcome: "succeeded",
  copiedFiles: 1203,
  copiedBytes: 5_242_880,
  deletedFiles: 0,
  ...overrides,
});

const source = (overrides: Partial<FileSource> = {}): FileSource => ({
  id: "s1",
  host: "old.example.com",
  port: 22,
  user: "deploy",
  sourceFolder: "/srv/site/files",
  volumeName: "data",
  folder: "",
  exclude: [],
  authorizedKey: LINE,
  keyFingerprint: "SHA256:key",
  hostKnown: true,
  volumeMounted: true,
  lastComparison: null,
  lastCopy: null,
  createdBy: "admin@example.com",
  createdAt: "2026-12-19T10:00:00.000Z",
  ...overrides,
});

const list = (items: FileSource[], volumes = [{ name: "data", path: "/var/www/files" }]): FileSourceList => ({
  items,
  volumes,
});

const action = (type: string, overrides: Partial<ActionEntry> = {}): ActionEntry => ({
  id: "a1",
  type,
  title: "Something about files",
  status: "queued",
  phase: null,
  projectName: "shop",
  serviceName: "web",
  createdAt: "2026-12-20T10:00:00.000Z",
  startedAt: null,
  finishedAt: null,
  error: null,
  hasLog: true,
  actorEmail: "admin@example.com",
  origin: "session",
  originDetail: null,
  ...overrides,
});
const underWay = (entry: ActionEntry) => ({ ...entry, log: "", logTruncated: false, logSeq: 0 });

const base = (extra: FakeRoute = {}): FakeRoute => ({
  "GET /projects": { projects: [{ name: "shop", createdAt: "2026-12-01T10:00:00.000Z", services: [] }] },
  [`GET ${SERVICE}`]: service,
  [`GET ${SERVICE}/storage`]: { mounts: [] },
  [`GET ${SERVICE}/metrics`]: withStatus(404, { error: { code: "not_found", message: "Not found." } }),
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

const isOff = (button: HTMLElement) => button.getAttribute("aria-disabled") === "true";
const section = async () => {
  const title = await screen.findByRole("heading", { name: "Files from another server" });
  return within(title.closest("section") as HTMLElement);
};
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const sent = (server: ReturnType<typeof installFakeServer>, method: string, path: string) =>
  server.calls.filter((call) => call.method === method && call.path === path).map(({ body }) => body);

describe("the files of another server", () => {
  it("wait for the service to have a volume", async () => {
    installFakeServer(base({ [`GET ${PATH}`]: list([], []) }));
    renderApp(PAGE);

    const files = await section();
    expect(isOff(await files.findByRole("button", { name: "Add a server" }))).toBe(true);
  });

  it("propose the folders to leave alone, which stay whoever's choice they are", async () => {
    const server = installFakeServer(
      base({ [`GET ${PATH}`]: list([]), [`POST ${PATH}`]: withStatus(201, source()) }),
    );
    renderApp(PAGE);

    fireEvent.click(await (await section()).findByRole("button", { name: "Add a server" }));
    const dialog = within(await screen.findByRole("dialog"));
    const exclude = dialog.getByLabelText(/^Folders to leave alone/) as HTMLTextAreaElement;
    type(dialog.getByLabelText("Folder on that server"), "/srv/www/sites/default/files");
    expect(exclude.value.split("\n")).toEqual(["private", "css", "js", "styles", "php"]);
    type(dialog.getByLabelText("Folder on that server"), "/srv/www/uploads");
    expect(exclude.value).toBe("");

    type(exclude, "cache\n\n  thumbs/small  ");
    type(dialog.getByLabelText("Folder on that server"), "/srv/www/sites/default/files");
    expect(exclude.value).toContain("thumbs/small");

    fireEvent.click(dialog.getByRole("button", { name: "Add" }));
    expect(await dialog.findByText("Enter a server name or an IP address")).toBeTruthy();
    expect(sent(server, "POST", PATH)).toEqual([]);

    type(dialog.getByLabelText("Server"), "old.example.com");
    type(dialog.getByLabelText("Account"), "deploy");
    server.set({ [`GET ${PATH}`]: list([source()]) });
    fireEvent.click(dialog.getByRole("button", { name: "Add" }));

    expect(await screen.findByText("Server added")).toBeTruthy();
    expect(sent(server, "POST", PATH)).toEqual([
      {
        host: "old.example.com",
        port: 22,
        user: "deploy",
        sourceFolder: "/srv/www/sites/default/files",
        volumeName: "data",
        folder: "",
        exclude: ["cache", "thumbs/small"],
      },
    ]);
  });

  it("start with the line to add there and the server's identity", async () => {
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: list([source({ hostKnown: false, port: 2222 })]),
        "POST /settings/known-hosts/scan": {
          items: [{ keyType: "ssh-ed25519", publicKey: "AAAAhost", fingerprint: "SHA256:host" }],
        },
        "POST /settings/known-hosts": withStatus(201, {}),
      }),
    );
    renderApp(PAGE);

    const files = await section();
    expect(await files.findByText("Identity to confirm")).toBeTruthy();
    expect(files.getByText(LINE)).toBeTruthy();
    expect(files.getByRole("button", { name: "Copy the line" })).toBeTruthy();
    expect(isOff(files.getByRole("button", { name: "Compare" }))).toBe(true);
    expect(files.queryByRole("button", { name: "Copy the files…" })).toBeNull();

    fireEvent.click(files.getByRole("button", { name: "Confirm its identity" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect((dialog.getByLabelText("Host") as HTMLInputElement).value).toBe("old.example.com");
    fireEvent.click(dialog.getByRole("button", { name: "Read the server's keys" }));
    server.set({ [`GET ${PATH}`]: list([source({ port: 2222 })]) });
    fireEvent.click(await dialog.findByRole("button", { name: "Trust this key" }));

    expect(await files.findByText("Never compared")).toBeTruthy();
    expect(sent(server, "POST", "/settings/known-hosts")).toEqual([
      { host: "old.example.com", port: 2222, publicKey: "ssh-ed25519 AAAAhost" },
    ]);
    expect(isOff(files.getByRole("button", { name: "Compare" }))).toBe(false);
  });

  it("are compared before anything is copied", async () => {
    const compare = (overrides: Partial<ActionEntry> = {}) => action("service.files-compare", overrides);
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: list([source()]),
        [`POST ${PATH}/s1/compare`]: withStatus(202, compare()),
        "GET /actions/a1": underWay(compare({ status: "running" })),
      }),
    );
    const app = renderApp(PAGE);

    const files = await section();
    fireEvent.click(await files.findByRole("button", { name: "Compare" }));
    expect(await screen.findByRole("region", { name: "Comparing the files" })).toBeTruthy();
    expect(files.getByText("In progress")).toBeTruthy();

    server.set({ [`GET ${PATH}`]: list([source({ lastComparison: comparison() })]) });
    app.emit(actionsTopic, compare({ status: "succeeded" }));

    expect(await files.findByText("Files to copy")).toBeTruthy();
    const figure = (name: string) => files.getByText(name).nextElementSibling?.textContent;
    expect([figure("New"), figure("Changed"), figure("Only here"), figure("To copy")]).toEqual([
      "1,200",
      "3",
      "7",
      "5.0 MB",
    ]);
    expect(files.getByText("2026-12/brochure.pdf")).toBeTruthy();
    expect(files.getByRole("button", { name: "Copy the files…" })).toBeTruthy();
  });

  it("keep the reason in sight when they could not be compared", async () => {
    const compare = (overrides: Partial<ActionEntry> = {}) => action("service.files-compare", overrides);
    installFakeServer(
      base({
        [`GET ${PATH}`]: list([source()]),
        [`POST ${PATH}/s1/compare`]: withStatus(202, compare()),
        "GET /actions/a1": underWay(compare({ status: "running" })),
      }),
    );
    const app = renderApp(PAGE);

    const files = await section();
    fireEvent.click(await files.findByRole("button", { name: "Compare" }));
    await screen.findByRole("region", { name: "Comparing the files" });
    app.emit(actionsTopic, compare({ status: "failed", error: "old.example.com refused the key." }));

    const alert = await files.findByRole("alert");
    expect(alert.textContent).toContain("The files could not be compared");
    expect(alert.textContent).toContain("old.example.com refused the key.");
  });

  it("say that some could not be read, rather than that none is only here", async () => {
    const unread = comparison({
      localFiles: null,
      extraFiles: null,
      problems: ["old.example.com:/srv/site/files/closed: Permission denied"],
    });
    installFakeServer(base({ [`GET ${PATH}`]: list([source({ lastComparison: unread })]) }));
    renderApp(PAGE);

    const files = await section();
    expect(await files.findByText("Read in part")).toBeTruthy();
    expect(files.getByText("old.example.com:/srv/site/files/closed: Permission denied")).toBeTruthy();
    expect(files.getByText("Only here").nextElementSibling?.textContent).toBe("—");

    fireEvent.click(files.getByRole("button", { name: "Copy the files…" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect((dialog.getByLabelText(/^Delete the files/) as HTMLInputElement).disabled).toBe(true);
    expect(dialog.getByText(/^Not possible for now/)).toBeTruthy();
  });

  it("are copied without deleting anything, unless it is asked for", async () => {
    const copy = (overrides: Partial<ActionEntry> = {}) => action("service.files-copy", overrides);
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: list([source({ lastComparison: comparison() })]),
        [`POST ${PATH}/s1/copy`]: withStatus(202, copy()),
        "GET /actions/a1": underWay(copy({ status: "running" })),
      }),
    );
    const app = renderApp(PAGE);
    const files = await section();
    const open = async () => {
      fireEvent.click(await files.findByRole("button", { name: "Copy the files…" }));
      return within(await screen.findByRole("dialog"));
    };

    const dialog = await open();
    expect(dialog.getByText(/^New: 1,200\. Changed, and replaced here: 3\. To copy: 5\.0 MB\./)).toBeTruthy();
    expect((dialog.getByLabelText(/^Delete the files/) as HTMLInputElement).checked).toBe(false);
    expect(dialog.queryByLabelText("Stop beyond (%)")).toBeNull();
    type(dialog.getByRole("textbox", { name: /data$/ }), "date");
    fireEvent.click(dialog.getByRole("button", { name: "Copy" }));
    expect(await dialog.findByText("Type the name to confirm")).toBeTruthy();
    expect(sent(server, "POST", `${PATH}/s1/copy`)).toEqual([]);

    fireEvent.click(dialog.getByLabelText(/^Delete the files/));
    type(dialog.getByLabelText("Stop beyond (%)"), "200");
    type(dialog.getByRole("textbox", { name: /data$/ }), "data");
    fireEvent.click(dialog.getByRole("button", { name: "Copy" }));
    expect(await dialog.findByText("Enter a whole number from 1 to 100")).toBeTruthy();
    type(dialog.getByLabelText("Stop beyond (%)"), "25");
    fireEvent.click(dialog.getByRole("button", { name: "Copy" }));

    expect(await screen.findByRole("region", { name: "Copying the files" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sent(server, "POST", `${PATH}/s1/copy`)).toEqual([
      { safetyBackup: true, deleteExtra: true, deleteLimitPercent: 25, confirm: "data" },
    ]);

    const done = source({ lastComparison: comparison(), lastCopy: copied({ deletedFiles: 7 }) });
    server.set({ [`GET ${PATH}`]: list([done]) });
    app.emit(actionsTopic, copy({ status: "succeeded" }));
    expect(await files.findByText("Copied")).toBeTruthy();
    expect(files.getByText(/1,203 files, 5\.0 MB, 7 deleted here/)).toBeTruthy();
    // What was counted before the copy says nothing of the folders any more.
    expect(files.queryByText("To copy")).toBeNull();
  });

  it("can be looked at by a viewer, and set up by a maintainer only", async () => {
    const compared = list([source({ lastComparison: comparison() })]);
    const server = installFakeServer(base({ ...memberAs("viewer"), [`GET ${PATH}`]: compared }));
    renderApp(PAGE);
    let files = await section();
    const names = ["Add a server", "Change", "Remove", "Compare", "Copy the files…"];
    await waitFor(() =>
      expect(names.map((name) => isOff(files.getByRole("button", { name })))).toEqual(names.map(() => true)),
    );
    fireEvent.click(files.getByRole("button", { name: "Compare" }));
    expect(server.calls.some(({ method }) => method === "POST")).toBe(false);
    resetApp();

    installFakeServer(
      base({ ...memberAs("operator"), [`GET ${PATH}`]: list([source({ hostKnown: false })]) }),
    );
    renderApp(PAGE);
    files = await section();
    expect(await files.findByText("An administrator does it in Settings, Known hosts.")).toBeTruthy();
    expect(files.queryByRole("button", { name: "Confirm its identity" })).toBeNull();
    await waitFor(() => expect(isOff(files.getByRole("button", { name: "Add a server" }))).toBe(true));
  });

  it("say when their volume is gone, and are forgotten without their files", async () => {
    const server = installFakeServer(
      base({
        [`GET ${PATH}`]: list([source({ volumeMounted: false, lastCopy: copied() })]),
        [`DELETE ${PATH}/s1`]: null,
      }),
    );
    renderApp(PAGE);
    const files = await section();
    expect(await files.findByText("Volume missing")).toBeTruthy();
    expect(isOff(files.getByRole("button", { name: "Copy the files…" }))).toBe(true);

    fireEvent.click(files.getByRole("button", { name: "Remove" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(/^The files already copied stay\./)).toBeTruthy();
    server.set({ [`GET ${PATH}`]: list([]) });
    fireEvent.click(dialog.getByRole("button", { name: "Remove" }));
    expect(await screen.findByText("Server removed")).toBeTruthy();
    expect(sent(server, "DELETE", `${PATH}/s1`)).toHaveLength(1);
  });
});
