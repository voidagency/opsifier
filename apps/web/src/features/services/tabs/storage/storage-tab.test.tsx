// @vitest-environment jsdom
import "../../../../testing/browser-stubs";
import type { MountEntry, ServiceDetail, UnkeptFiles } from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { installFakeServer, renderApp, resetApp, withStatus } from "../../../../testing/appHarness";

afterEach(resetApp);

const STORAGE = "/projects/shop/services/web/storage";
const LONG_AGO = "2026-01-01T00:00:00.000Z";

const detail: ServiceDetail = {
  projectName: "shop",
  name: "web",
  type: "app",
  status: "running",
  replicas: { running: 1, desired: 1 },
  activeAction: null,
  runtimeUncertain: null,
  wake: ["succeeded"],
  lastDeployedAt: LONG_AGO,
  createdAt: LONG_AGO,
  source: { type: "image", image: "nginx:alpine", username: null, hasPassword: false },
  notes: "",
  notesHidden: false,
  stopped: false,
  primaryUrl: null,
  pendingChanges: false,
  answering: null,
};

const unkept = (overrides: Partial<UnkeptFiles> = {}): UnkeptFiles => ({
  lookedAt: LONG_AGO,
  folders: [],
  others: 0,
  partial: false,
  dataFolders: [],
  ...overrides,
});

async function open(found: UnkeptFiles | ReturnType<typeof withStatus>, mounts: MountEntry[] = []) {
  const server = installFakeServer({
    "GET /projects": { projects: [{ name: "shop", createdAt: LONG_AGO, services: [] }] },
    "GET /projects/shop/services/web": detail,
    [`GET ${STORAGE}`]: { mounts },
    [`GET ${STORAGE}/unkept`]: found,
    [`POST ${STORAGE}/mounts`]: withStatus(201, { mounts }),
  });
  renderApp("/projects/shop/app/web/storage");
  await screen.findByRole("heading", { name: "Mounts" });
  return server;
}

const uploads = { path: "/app/uploads", files: 31, bytes: 2048, lastWrittenAt: LONG_AGO, inImage: false };
const section = async () =>
  (await screen.findByRole("heading", { name: "Outside the mounts" })).closest("section") as HTMLElement;
const typed = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value;

describe("what a service writes outside its mounts", () => {
  it("is put on a volume in one go, under a name that is free", async () => {
    const server = await open(
      unkept({ folders: [uploads], dataFolders: ["/data"], others: 2, partial: true }),
      [{ type: "volume", name: "uploads", mountPath: "/elsewhere" }],
    );
    const shown = within(await section());
    expect(await shown.findByText(/31 files · 2.0 KB/)).toBeTruthy();
    expect(shown.getByText("/data")).toBeTruthy();
    expect(shown.getByText(/^2 more folders\. There are too many files/)).toBeTruthy();

    fireEvent.click(shown.getAllByRole("button", { name: "Put on a volume" })[0] as HTMLElement);
    expect(typed("Name")).toBe("uploads-2");
    expect(typed("Path in the container")).toBe("/app/uploads");
    expect(screen.queryByText(/The image has files in this folder too/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() =>
      expect(server.calls.find(({ method }) => method === "POST")).toMatchObject({
        path: `${STORAGE}/mounts`,
        body: { type: "volume", name: "uploads-2", mountPath: "/app/uploads" },
      }),
    );
  });

  it("warns about a folder the image has files in, and offers nothing where Docker can't mount", async () => {
    await open(
      unkept({
        folders: [
          { ...uploads, inImage: true },
          { ...uploads, path: "/", inImage: true },
        ],
      }),
    );
    const buttons = await within(await section()).findAllByRole("button", { name: "Put on a volume" });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0] as HTMLElement);
    expect(screen.getByText(/The image has files in this folder too/)).toBeTruthy();
  });

  it("says when there is nothing to keep", async () => {
    await open(unkept());
    expect(await screen.findByText("Nothing worth keeping is written outside the mounts.")).toBeTruthy();
  });

  it("doesn't say so when it didn't look at everything", async () => {
    await open(unkept({ partial: true }));
    expect(await screen.findByText(/there are too many files to look at them all\.$/)).toBeTruthy();
    expect(screen.queryByText("Nothing worth keeping is written outside the mounts.")).toBeNull();
  });

  it("is not there for a service that doesn't run", async () => {
    await open(unkept({ lookedAt: null }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Outside the mounts" })).toBeNull());
  });
});
