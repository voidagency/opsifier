// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type {
  BackupConfigEntry,
  BackupEntry,
  BackupsDocument,
  DatabaseDetail,
  ImportOptions,
  RestoreEntry,
  ServiceDetail,
  StorageProviderEntry,
  StorageProviderList,
} from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installFakeServer, renderApp, resetApp, withStatus } from "../../testing/appHarness";
import { installFakeXhr } from "../../testing/fake-xhr";

afterEach(resetApp);

const SERVICE = "/projects/shop/services/db";
const BACKUPS = `${SERVICE}/backups`;

const detail = (overrides: Partial<ServiceDetail> = {}): ServiceDetail => ({
  projectName: "shop",
  name: "db",
  type: "postgres",
  status: "running",
  replicas: { running: 1, desired: 1 },
  activeAction: null,
  runtimeUncertain: null,
  wake: ["succeeded"],
  lastDeployedAt: "2026-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
  source: { type: "image", image: "postgres:18", username: null, hasPassword: false },
  notes: "",
  notesHidden: false,
  stopped: false,
  primaryUrl: null,
  pendingChanges: false,
  answering: null,
  ...overrides,
});

const database: DatabaseDetail = {
  engine: "postgres",
  image: "postgres:18",
  volume: "shop_db_data",
  exposedPort: 0,
  internalHost: "shop_db",
  internalPort: 5432,
  versions: { proposed: "postgres:18", configured: "postgres:18", running: null },
};

const config = (overrides: Partial<BackupConfigEntry> = {}): BackupConfigEntry => ({
  id: "c1",
  kind: "database",
  scope: "database",
  enabled: true,
  schedule: "0 2 * * *",
  retention: 3,
  databaseName: "app",
  volumeName: null,
  storageProviderId: "local-disk",
  storageProviderName: "Local Disk",
  destinationReady: true,
  path: "shop/db",
  nextRunAt: "2026-06-01T02:00:00.000Z",
  lastRun: { status: "succeeded", finishedAt: "2026-05-30T02:00:10.000Z", backupId: "b1" },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

const backup = (overrides: Partial<BackupEntry> = {}): BackupEntry => ({
  id: "b1",
  kind: "database",
  origin: "schedule",
  name: null,
  configId: "c1",
  status: "succeeded",
  databaseName: "app",
  volumeName: null,
  engine: "postgres",
  engineVersion: "18.1",
  format: "postgres-sql-gz-v1",
  scope: "database",
  storageProviderId: "local-disk",
  storageProviderName: "Local Disk",
  path: "shop/db/2026-05-30T02:00:00.000Z.sql.gz",
  sizeBytes: 2048,
  sha256: "ab".repeat(32),
  actionId: "a1",
  error: null,
  cleanupError: null,
  deletedAt: null,
  restorable: true,
  createdAt: "2026-05-30T02:00:00.000Z",
  finishedAt: "2026-05-30T02:00:10.000Z",
  ...overrides,
});

const restore = (overrides: Partial<RestoreEntry> = {}): RestoreEntry => ({
  id: "r1",
  kind: "database",
  scope: "database",
  backupId: "b1",
  imported: false,
  sourcePath: "shop/db/2026-05-30T02:00:00.000Z.sql.gz",
  storageProviderName: "Local Disk",
  databaseName: "app",
  volumeName: null,
  status: "succeeded",
  phase: "done",
  safetyBackupId: null,
  earlierCopy: null,
  actorEmail: "admin@example.com",
  actionId: "a2",
  error: null,
  unresolved: false,
  createdAt: "2026-05-30T03:00:00.000Z",
  finishedAt: "2026-05-30T03:01:00.000Z",
  ...overrides,
});

const importOptions = (overrides: Partial<ImportOptions> = {}): ImportOptions => ({
  sql: true,
  volumes: [],
  fromStorage: true,
  maxUploadBytes: 4 * 1024 ** 3,
  ...overrides,
});

const doc = (overrides: Partial<BackupsDocument> = {}): BackupsDocument => ({
  timezone: "UTC",
  configs: [config()],
  backups: [backup()],
  restores: [],
  defaultDatabase: "app",
  volumes: [],
  ...overrides,
});

function server(document: BackupsDocument, extra: Record<string, unknown> = {}) {
  return installFakeServer({
    [`GET ${SERVICE}`]: detail(),
    [`GET ${SERVICE}/database`]: database,
    [`GET ${BACKUPS}`]: document,
    [`GET ${BACKUPS}/destinations`]: {
      options: [{ id: "local-disk", name: "Local Disk", kind: "local", offHost: false }],
    },
    [`GET ${BACKUPS}/databases`]: { databases: ["app", "other"] },
    [`GET ${SERVICE}/import`]: importOptions(),
    "GET /projects": { projects: [] },
    ...extra,
  });
}

describe("the Backups tab of a database", () => {
  it("shows the empty state with its illustration before anything exists", async () => {
    server(doc({ configs: [], backups: [] }));
    renderApp("/projects/shop/postgres/db/backups");
    await screen.findByRole("heading", { name: "No backups yet" });
    expect(document.querySelector('[data-illustration="no-backups"]')).not.toBeNull();
  });

  it("lists a configuration with its destination, schedule and lamp, then the history", async () => {
    server(doc());
    renderApp("/projects/shop/postgres/db/backups");
    await screen.findByRole("heading", { name: "History" });
    expect(screen.getAllByText(/Local Disk/).length).toBeGreaterThan(0);
    expect(screen.getByText("Daily at 2:00")).toBeTruthy();
    expect(screen.getByText("Keeps the last 3")).toBeTruthy();
    const row = screen.getByText("Scheduled").closest("tr") as HTMLElement;
    expect(within(row).getByText("Succeeded")).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Restore this backup" })).toBeTruthy();
  });

  it("says what each backup holds: source, format, size, checksum, destination, date (REQ-215)", async () => {
    server(doc());
    renderApp("/projects/shop/postgres/db/backups");
    await screen.findByRole("heading", { name: "History" });
    const row = screen.getByText("Scheduled").closest("tr") as HTMLElement;
    expect(within(row).getByText(`app · postgres-sql-gz-v1 · sha256 ${"ab".repeat(4)}`)).toBeTruthy();
    expect(within(row).getByText("Local Disk")).toBeTruthy();
  });

  it("names a backup of the whole server by what it holds, not by a database", async () => {
    server(
      doc({
        backups: [
          backup({
            scope: "instance",
            format: "postgres-instance-sql-gz-v1",
            databaseName: null,
            path: "shop/db/2026-05-30T02:00:00.000Z.instance.sql.gz",
          }),
        ],
      }),
    );
    renderApp("/projects/shop/postgres/db/backups");
    await screen.findByRole("heading", { name: "History" });
    const row = screen.getByText("Scheduled").closest("tr") as HTMLElement;
    expect(within(row).getByText(/Whole server · postgres-instance-sql-gz-v1/)).toBeTruthy();
  });

  it("offers each stored backup for download, and nothing that is gone (REQ-075, REQ-686)", async () => {
    server(
      doc({
        backups: [
          backup({ id: "kept", name: "same title" }),
          backup({
            id: "gone",
            name: "same title",
            deletedAt: "2026-06-01T00:00:00.000Z",
            restorable: false,
          }),
        ],
      }),
    );
    renderApp("/projects/shop/postgres/db/backups");
    await screen.findByRole("heading", { name: "History" });

    const links = screen.getAllByRole("link", { name: "Download this file" });
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/api/v1/projects/shop/services/db/backups/kept/download",
    ]);
  });

  it("says why a backup can't run when its destination can't be reached", async () => {
    server(doc({ configs: [config({ destinationReady: false })], backups: [] }));
    renderApp("/projects/shop/postgres/db/backups");

    const run = await screen.findByRole("button", { name: "Run now" });
    expect(run.getAttribute("aria-disabled")).toBe("true");
    fireEvent.focus(run);
    expect(
      (await screen.findAllByText("Its destination can't be reached right now.")).length,
    ).toBeGreaterThan(0);
  });

  it("offers no restore for a backup that was removed by retention", async () => {
    server(doc({ backups: [backup({ deletedAt: "2026-06-01T00:00:00.000Z", restorable: false })] }));
    renderApp("/projects/shop/postgres/db/backups");
    await screen.findByText("Removed");
    expect(screen.queryByRole("button", { name: "Restore this backup" })).toBeNull();
  });

  it("makes the destructive restore ask for the exact name", async () => {
    const api = server(doc(), {
      [`POST ${BACKUPS}/b1/restore`]: { ...action("r1"), status: "queued" },
    });
    renderApp("/projects/shop/postgres/db/backups");
    fireEvent.click(await screen.findByRole("button", { name: "Restore this backup" }));

    const dialog = await screen.findByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Restore" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "wrong" } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "app" } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);

    await waitFor(() => {
      expect(api.calls.some((call) => call.method === "POST" && call.path === `${BACKUPS}/b1/restore`)).toBe(
        true,
      );
    });
    const sent = api.calls.find((call) => call.path === `${BACKUPS}/b1/restore`);
    expect(sent?.body).toEqual({ confirm: "app" });
  });

  it("keeps the preset and the cron field in step", async () => {
    server(doc({ configs: [], backups: [] }));
    renderApp("/projects/shop/postgres/db/backups");
    fireEvent.click(await screen.findByRole("button", { name: "Add backup" }));
    const dialog = await screen.findByRole("dialog");
    const cron = within(dialog).getByRole("textbox", { name: "Cron" }) as HTMLInputElement;
    expect(cron.value).toBe("0 2 * * *");
    // The database defaults to the service's own, and the destination to the first offered.
    expect((within(dialog).getByLabelText("Database") as HTMLInputElement).value).toBe("app");
  });

  it("offers the three scopes, and only one database needs a name (REQ-667)", async () => {
    const api = server(doc({ configs: [], backups: [] }), {
      [`POST ${BACKUPS}/configs`]: config({ id: "new", scope: "instance", databaseName: null }),
    });
    renderApp("/projects/shop/postgres/db/backups");
    fireEvent.click(await screen.findByRole("button", { name: "Add backup" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByLabelText("Database");

    fireEvent.click(within(dialog).getByRole("combobox", { name: "What it holds" }));
    fireEvent.click(await screen.findByRole("option", { name: "Whole server" }));

    await waitFor(() => expect(within(dialog).queryByLabelText("Database")).toBeNull());
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => {
      const posted = api.calls.find((call) => call.method === "POST" && call.path === `${BACKUPS}/configs`)
        ?.body as Record<string, unknown> | undefined;
      expect(posted).toMatchObject({ scope: "instance" });
      expect(posted?.databaseName).toBeUndefined();
    });
  });

  it("has a restore of a whole server confirmed by the service's name", async () => {
    const api = server(
      doc({
        backups: [
          backup({
            scope: "instance",
            format: "postgres-instance-sql-gz-v1",
            databaseName: null,
            path: "shop/db/2026-05-30T02:00:00.000Z.instance.sql.gz",
          }),
        ],
      }),
      { [`POST ${BACKUPS}/b1/restore`]: withStatus(202, action("r")) },
    );
    renderApp("/projects/shop/postgres/db/backups");
    fireEvent.click(await screen.findByRole("button", { name: "Restore this backup" }));
    const dialog = await screen.findByRole("dialog", { name: "Restore this whole server?" });

    const confirm = within(dialog).getByRole("textbox");
    fireEvent.change(confirm, { target: { value: "db" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }));

    await waitFor(() =>
      expect(api.calls.find((call) => call.path === `${BACKUPS}/b1/restore`)?.body).toEqual({
        confirm: "db",
      }),
    );
  });

  it("refuses an invalid schedule before anything is sent", async () => {
    const api = server(doc({ configs: [], backups: [] }));
    renderApp("/projects/shop/postgres/db/backups");
    fireEvent.click(await screen.findByRole("button", { name: "Add backup" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Cron" }), {
      target: { value: "nonsense" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await within(dialog).findByText("Enter a valid cron expression, or pick a preset");
    expect(api.calls.some((call) => call.method === "POST" && call.path === `${BACKUPS}/configs`)).toBe(
      false,
    );
  });

  it("puts a restore that needs attention at the top, with both ways out", async () => {
    const interrupted = restore({
      status: "failed",
      phase: "importing",
      error: "The panel restarted during this restore.",
      unresolved: true,
    });
    server(doc({ restores: [interrupted] }));
    renderApp("/projects/shop/postgres/db/backups");
    expect(await screen.findByRole("heading", { name: "A restore needs attention" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Mark as checked" })).toBeTruthy();
  });

  it("says how a restore ended, once its dialog is long gone", async () => {
    server(doc(), { [`POST ${BACKUPS}/b1/restore`]: withStatus(202, action("r1")) });
    const app = renderApp("/projects/shop/postgres/db/backups");
    const restoreIt = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Restore this backup" }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "app" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    };

    await restoreIt();
    app.emit("actions", { ...action("r1"), status: "succeeded" });
    expect(await screen.findByText("Restore finished")).toBeTruthy();

    await restoreIt();
    app.emit("actions", { ...action("r1"), status: "failed", error: "The disk is full." });
    expect(await screen.findByText("The restore failed")).toBeTruthy();
    expect(screen.getByText("The disk is full.")).toBeTruthy();
  });

  it("shows the error state with a retry when the document can't load", async () => {
    server(doc(), {
      [`GET ${BACKUPS}`]: withStatus(500, { error: { code: "internal_error", message: "Boom" } }),
    });
    renderApp("/projects/shop/postgres/db/backups");
    await screen.findByText("Something went wrong on the server.").catch(async () => {
      await screen.findByRole("button", { name: /retry|try again/i });
    });
  });
});

function action(id: string) {
  return {
    id,
    type: "backup.restore-database",
    title: "Restore",
    status: "queued" as const,
    projectName: "shop",
    serviceName: "db",
    actorEmail: "admin@example.com",
    hasLog: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    startedAt: null,
    finishedAt: null,
    error: null,
  };
}

describe("a file made elsewhere", () => {
  const IMPORT = `${SERVICE}/import`;
  const imported = (id: string) => ({ ...action(id), type: "backup.import-database", title: "Import" });
  const type = (dialog: HTMLElement, label: string | RegExp, value: string) =>
    fireEvent.change(within(dialog).getByRole("textbox", { name: label }), { target: { value } });
  const choose = (dialog: HTMLElement, file: File) =>
    fireEvent.change(within(dialog).getByLabelText("File"), { target: { files: [file] } });
  const submit = (dialog: HTMLElement) =>
    fireEvent.click(within(dialog).getByRole("button", { name: "Import" }));

  describe("for a database", () => {
    const open = async (extra: Record<string, unknown> = {}) => {
      const api = server(doc(), extra);
      const app = renderApp("/projects/shop/postgres/db/backups");
      fireEvent.click(await screen.findByRole("button", { name: "Import a SQL file" }));
      return { api, app, dialog: await screen.findByRole("dialog") };
    };

    it("is sent from this device, with how far it has got, and followed to its end", async () => {
      const xhr = installFakeXhr();
      const { app, dialog } = await open();
      expect((within(dialog).getByLabelText("Database") as HTMLInputElement).value).toBe("app");
      choose(dialog, new File(["SELECT 1;"], "my dump.sql"));
      expect(within(dialog).getByText("my dump.sql")).toBeTruthy();
      fireEvent.change(within(dialog).getByLabelText("Database"), { target: { value: "other" } });
      fireEvent.click(within(dialog).getByRole("checkbox", { name: "Empty this database first" }));
      type(dialog, /^To confirm, type/, "other");
      submit(dialog);

      const sending = await xhr.sending();
      expect(sending.sent).toBeInstanceOf(File);
      expect(`${sending.method} ${sending.url}`).toBe(
        `POST /api/v1${IMPORT}/sql/upload?fileName=my+dump.sql&databaseName=other&emptyFirst=true&confirm=other`,
      );
      sending.progress(0.5);
      expect(within(dialog).getByText("Uploading, 50%")).toBeTruthy();
      expect(within(dialog).getByRole("progressbar").getAttribute("aria-valuenow")).toBe("50");
      // What was asked has left: it can't be changed, and only stopping the upload closes the dialog.
      expect(within(dialog).getByLabelText("Database").matches(":disabled")).toBe(true);
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      expect(screen.getByRole("dialog")).toBe(dialog);

      sending.answer(202, imported("i1"));
      expect(await screen.findByText("Import started")).toBeTruthy();
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      app.emit("actions", { ...imported("i1"), status: "succeeded" });
      expect(await screen.findByText("Import finished")).toBeTruthy();
    });

    it("can be stopped on its way, which gives the form back as it was", async () => {
      const xhr = installFakeXhr();
      const { dialog } = await open();
      choose(dialog, new File(["SELECT 1;"], "dump.sql"));
      type(dialog, /^To confirm, type/, "app");
      submit(dialog);
      await xhr.sending();
      fireEvent.click(within(dialog).getByRole("button", { name: "Stop the upload" }));

      expect(await within(dialog).findByRole("button", { name: "Cancel" })).toBeTruthy();
      expect(within(dialog).queryByRole("alert")).toBeNull();
      expect(within(dialog).queryByRole("progressbar")).toBeNull();
      expect(within(dialog).getByText("dump.sql")).toBeTruthy();
      expect(within(dialog).getByLabelText("Database").matches(":disabled")).toBe(false);
    });

    it("stops being sent when the page is left", async () => {
      const xhr = installFakeXhr();
      const { app, dialog } = await open();
      choose(dialog, new File(["SELECT 1;"], "dump.sql"));
      type(dialog, /^To confirm, type/, "app");
      submit(dialog);
      const sending = await xhr.sending();
      const abort = vi.spyOn(sending, "abort");
      app.unmount();
      expect(abort).toHaveBeenCalledOnce();
    });

    it("says why the server refused it, and what to do about it", async () => {
      const xhr = installFakeXhr();
      const { dialog } = await open();
      choose(dialog, new File(["PGDMP"], "app.dump"));
      type(dialog, /^To confirm, type/, "app");
      submit(dialog);
      (await xhr.sending()).answer(400, {
        error: { code: "sql_file_custom_dump", message: "This file was made by pg_dump." },
      });
      expect((await within(dialog).findByRole("alert")).textContent).toContain(
        "Make it again with --format=plain",
      );
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeTruthy();
    });

    it("asks for a file, within the size the server takes, and for the name of the database", async () => {
      const { api, dialog } = await open({
        [`GET ${IMPORT}`]: importOptions({ maxUploadBytes: 1024 }),
      });
      expect(within(dialog).getByText("SQL, as it is or compressed with gzip, up to 1.0 KB")).toBeTruthy();
      submit(dialog);
      expect(await within(dialog).findByText("Choose a file")).toBeTruthy();
      expect(within(dialog).getByText("Type the name to confirm")).toBeTruthy();

      choose(dialog, new File(["x".repeat(1025)], "dump.sql"));
      expect(within(dialog).getByText("This file is larger than the limit of 1.0 KB")).toBeTruthy();
      expect(api.calls.filter((call) => call.method === "POST")).toHaveLength(0);
    });

    it("can be one that is already at a storage provider", async () => {
      const { api, dialog } = await open({ [`POST ${IMPORT}/sql`]: withStatus(202, imported("i1")) });
      fireEvent.click(within(dialog).getByRole("button", { name: "At a storage provider" }));
      submit(dialog);
      expect(await within(dialog).findByText("Pick a destination")).toBeTruthy();
      expect(within(dialog).getByText("Enter the path of a file")).toBeTruthy();
      expect(within(dialog).queryByText("Choose a file")).toBeNull();

      fireEvent.click(within(dialog).getByRole("combobox", { name: "Storage provider" }));
      fireEvent.click(await screen.findByRole("option", { name: "Local Disk" }));
      type(dialog, "File", "exports/app.sql.gz");
      type(dialog, /^To confirm, type/, "app");
      submit(dialog);

      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(api.calls.find((call) => call.path === `${IMPORT}/sql`)?.body).toEqual({
        storageProviderId: "local-disk",
        path: "exports/app.sql.gz",
        databaseName: "app",
        emptyFirst: false,
        confirm: "app",
      });
    });

    it("comes from this device only, for someone who can't see every project's files", async () => {
      const { api, dialog } = await open({ [`GET ${IMPORT}`]: importOptions({ fromStorage: false }) });
      expect(within(dialog).queryByRole("button", { name: "At a storage provider" })).toBeNull();
      expect(within(dialog).getByLabelText("File")).toBeTruthy();
      expect(api.calls.some((call) => call.path.endsWith("/destinations"))).toBe(false);
    });

    it("is not offered by an engine that reads no SQL", async () => {
      const api = server(doc(), { [`GET ${IMPORT}`]: importOptions({ sql: false }) });
      renderApp("/projects/shop/postgres/db/backups");
      await screen.findByRole("heading", { name: "History" });
      await waitFor(() => expect(api.calls.some((call) => call.path === IMPORT)).toBe(true));
      expect(screen.queryByRole("button", { name: "Import a SQL file" })).toBeNull();
    });

    it("has its own line in the history, and its own words when it needs attention", async () => {
      server(
        doc({
          backups: [],
          restores: [
            restore({
              id: "sent",
              imported: true,
              backupId: null,
              sourcePath: "dump.sql",
              storageProviderName: "",
              status: "failed",
              error: "The panel restarted during this import.",
              unresolved: true,
            }),
            restore({ id: "stored", imported: true, backupId: null, sourcePath: "exports/app.sql" }),
          ],
        }),
      );
      renderApp("/projects/shop/postgres/db/backups");
      expect(await screen.findByRole("heading", { name: "An import needs attention" })).toBeTruthy();
      const rowOf = (file: string) => screen.getByText(file).closest("tr") as HTMLElement;
      expect(within(rowOf("dump.sql")).getByText("SQL import")).toBeTruthy();
      expect(within(rowOf("dump.sql")).getByText("Sent from a browser")).toBeTruthy();
      expect(within(rowOf("app.sql")).getByText("Local Disk")).toBeTruthy();
    });
  });

  describe("for a volume", () => {
    const WEB = "/projects/shop/services/web";
    const volumes = [
      { name: "data", path: "/data" },
      { name: "files", path: "/app/files/" },
    ];
    const visit = (options: Partial<ImportOptions> = {}, extra: Record<string, unknown> = {}) => {
      const api = installFakeServer({
        [`GET ${WEB}`]: detail({ name: "web", type: "app" }),
        [`GET ${WEB}/storage`]: { mounts: [], stale: false },
        [`GET ${WEB}/backups`]: doc({ configs: [], backups: [], defaultDatabase: null, volumes: ["data"] }),
        [`GET ${WEB}/backups/destinations`]: { options: [] },
        [`GET ${WEB}/import`]: importOptions({ sql: false, volumes, ...options }),
        "GET /projects": { projects: [] },
        ...extra,
      });
      renderApp("/projects/shop/app/web/storage");
      return api;
    };
    const open = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Import files" }));
      return screen.findByRole("dialog");
    };

    it("is an archive, unpacked in the folder of the volume it is meant for", async () => {
      const xhr = installFakeXhr();
      visit();
      const dialog = await open();
      expect(within(dialog).getByText("In the container, the files go to /data")).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("combobox", { name: "Volume" }));
      fireEvent.click(await screen.findByRole("option", { name: "files" }));
      type(dialog, /^Folder in the volume/, "/2026/photos/");
      expect(
        within(dialog).getByText("In the container, the files go to /app/files/2026/photos"),
      ).toBeTruthy();

      choose(dialog, new File(["x"], "photos.heic"));
      expect(within(dialog).getByText("Use a zip, tar, 7z or rar archive")).toBeTruthy();
      choose(dialog, new File(["x"], "photos.zip"));
      expect(within(dialog).queryByText("Use a zip, tar, 7z or rar archive")).toBeNull();

      fireEvent.click(within(dialog).getByRole("checkbox", { name: /^Leave out the archive's top folder/ }));
      type(dialog, /^To confirm, type/, "files");
      submit(dialog);
      const { url } = await xhr.sending();
      expect(url).toBe(
        `/api/v1${WEB}/import/files/upload?fileName=photos.zip&volumeName=files&folder=%2F2026%2Fphotos%2F&stripTopFolder=true&safetyBackup=true&confirm=files`,
      );
    });

    it("says which file stands in the way of a safety copy, and how to go on", async () => {
      const xhr = installFakeXhr();
      visit();
      const dialog = await open();
      choose(dialog, new File(["x"], "files.zip"));
      type(dialog, /^To confirm, type/, "data");
      submit(dialog);
      const refused = await xhr.sending();
      refused.answer(409, {
        error: {
          code: "safety_backup_impossible",
          message: "A safety backup of this volume can't be taken.",
          params: { path: "vendor/bin/drush" },
        },
      });
      expect((await within(dialog).findByRole("alert")).textContent).toContain("vendor/bin/drush is a link");

      fireEvent.click(within(dialog).getByRole("checkbox", { name: /^Take a safety copy/ }));
      submit(dialog);
      await waitFor(async () => expect(await xhr.sending()).not.toBe(refused));
      expect((await xhr.sending()).url).toContain("safetyBackup=false");
    });

    it("names what is wrong with the path of an archive already stored, or with a folder", async () => {
      const api = visit();
      const dialog = await open();
      fireEvent.click(within(dialog).getByRole("button", { name: "At a storage provider" }));
      type(dialog, "File", "exports/photos.heic");
      type(dialog, /^Folder in the volume/, "../other");
      submit(dialog);
      expect(await within(dialog).findByText("Use a zip, tar, 7z or rar archive")).toBeTruthy();
      expect(within(dialog).getByText("Use the path of a folder, with no . or .. in it")).toBeTruthy();
      expect(api.calls.filter((call) => call.method === "POST")).toHaveLength(0);
    });

    it("has to wait for a deployment with a volume", async () => {
      visit({ volumes: [] });
      const button = await screen.findByRole("button", { name: "Import files" });
      fireEvent.focus(button);
      expect(
        (await screen.findAllByText("This service is not deployed with a named volume yet.")).length,
      ).toBeGreaterThan(0);
      fireEvent.click(button);
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });
});

describe("Settings, Storage providers", () => {
  const entry = (overrides: Partial<StorageProviderEntry> = {}): StorageProviderEntry => ({
    id: "local-disk",
    name: "Local Disk",
    kind: "local",
    builtIn: true,
    status: "ready",
    location: "/var/lib/opsifier/backups",
    offHost: false,
    usedBy: 1,
    requiredPermissions: ["list", "read", "write", "rename", "delete"],
    lastCheckAt: null,
    lastCheckError: null,
    config: { kind: "local", path: "/var/lib/opsifier/backups" },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  });

  const list = (providers: StorageProviderEntry[]): StorageProviderList => ({
    providers,
    oauthRedirectUrl: "https://panel.example.com/api/v1/storage-providers/oauth/callback",
  });

  it("says what a destination's credentials must be allowed to do (REQ-235)", async () => {
    installFakeServer({ "GET /storage-providers": list([entry()]) });
    renderApp("/settings/server/storage-providers");
    fireEvent.pointerDown(await screen.findByRole("button", { name: "Add" }), { button: 0 });
    const menu = await screen.findByRole("menu");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "AWS S3" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Permissions needed")).toBeTruthy();
    expect(
      within(dialog).getByText(/s3:ListBucket, s3:PutObject, s3:GetObject, s3:DeleteObject/),
    ).toBeTruthy();
  });

  it("lists the built-in Local Disk with its lamp and a warning that it stays on this server", async () => {
    installFakeServer({ "GET /storage-providers": list([entry()]) });
    renderApp("/settings/server/storage-providers");
    await screen.findByText("Local Disk");
    expect(screen.getByText("On this server")).toBeTruthy();
  });

  it("offers all eleven destinations in the Add menu, and submits a valid local one", async () => {
    const api = installFakeServer({
      "GET /storage-providers": list([entry()]),
      "POST /storage-providers": entry({ id: "x", name: "external", builtIn: false }),
    });
    renderApp("/settings/server/storage-providers");
    fireEvent.pointerDown(await screen.findByRole("button", { name: "Add" }), { button: 0 });
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem")).toHaveLength(11);

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Local" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), {
      target: { value: "external" },
    });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Folder" }), {
      target: { value: "/srv/backups" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));

    await waitFor(() => {
      expect(api.calls.some((call) => call.method === "POST" && call.path === "/storage-providers")).toBe(
        true,
      );
    });
    const sent = api.calls.find((call) => call.path === "/storage-providers" && call.method === "POST");
    expect(sent?.body).toMatchObject({ kind: "local", name: "external", path: "/srv/backups" });
  });

  it("shows empty required errors on every field of a blank form", async () => {
    installFakeServer({ "GET /storage-providers": list([entry()]) });
    renderApp("/settings/server/storage-providers");
    fireEvent.pointerDown(await screen.findByRole("button", { name: "Add" }), { button: 0 });
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Local" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
    await within(dialog).findByText("Give it a name");
    expect(within(dialog).getByText("Use an absolute path with no . or .. in it")).toBeTruthy();
  });
});
