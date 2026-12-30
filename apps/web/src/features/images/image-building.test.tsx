// @vitest-environment jsdom
import "../../testing/browser-stubs";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { installFakeServer, renderApp, resetApp, withStatus } from "../../testing/appHarness";
import { builderOf, LONG_AGO, registryOf } from "./testing";

afterEach(resetApp);

const PAGE = "/settings/server/image-building";
const STARTED = {
  id: "act3",
  type: "image.builder",
  title: "Let the server build images",
  status: "running",
  projectName: null,
  serviceName: null,
  error: null,
  createdAt: LONG_AGO,
  startedAt: LONG_AGO,
  finishedAt: null,
  hasLog: true,
  actorEmail: "admin@example.com",
};
const sent = (server: ReturnType<typeof installFakeServer>) =>
  server.calls.filter(({ method }) => method !== "GET");

describe("the servers that build", () => {
  it("shows what each gives, and how each processor runs there", async () => {
    installFakeServer({
      "GET /image-builders": {
        items: [
          builderOf({ mirror: { id: "d2", name: "Office", address: "registry.example.com" }, waiting: 2 }),
        ],
      },
      "GET /image-destinations": { items: [] },
    });
    renderApp(PAGE);
    const servers = within(await screen.findByRole("region", { name: "Servers that build" }));
    expect(
      await servers.findByText("2 cores · 4 GB of memory · 1 build at once · 20 GB of cache"),
    ).toBeTruthy();
    expect(servers.getByText("ARM: its own processor · Intel or AMD: emulated by the server")).toBeTruthy();
    expect(servers.getByText("Docker Hub images first from Office")).toBeTruthy();
    expect(servers.getByText(/2 waiting/)).toBeTruthy();
  });

  it("lets the panel's own server build, within limits, and says who can read what", async () => {
    const server = installFakeServer({
      "GET /image-builders": { items: [] },
      "GET /image-destinations": {
        items: [registryOf({ id: "d2", name: "Office", address: "registry.example.com" })],
      },
      "PUT /image-builders/main": withStatus(202, STARTED),
      "GET /actions/act3": { ...STARTED, log: "Starting the builder\n", logTruncated: false, logSeq: 1 },
    });
    renderApp(PAGE);
    expect(await screen.findByText("No server builds images")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Let a server build" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Let a server build" }));
    expect(
      dialog.getByText(/Whoever administers this server can read what a build there is given/),
    ).toBeTruthy();
    expect(dialog.getByText(/what it answers for a name is what is used/)).toBeTruthy();
    // Every build holds that account, so it should open nothing but those copies.
    expect(dialog.getByText(/Every build is given its account, and any step can read it/)).toBeTruthy();
    expect(dialog.getByText(/not what one writes while it runs\. A build begins once 10 GB/)).toBeTruthy();

    fireEvent.change(dialog.getByRole("spinbutton", { name: "Memory, in GB" }), { target: { value: "0" } });
    fireEvent.click(dialog.getByRole("button", { name: "Let it build" }));
    expect(await dialog.findByText("At least 1 GB.")).toBeTruthy();
    expect(sent(server)).toEqual([]);

    fireEvent.change(dialog.getByRole("spinbutton", { name: "Memory, in GB" }), { target: { value: "8" } });
    fireEvent.change(dialog.getByRole("spinbutton", { name: "Cores" }), { target: { value: "4" } });
    fireEvent.click(dialog.getByRole("button", { name: "Let it build" }));
    await waitFor(() =>
      expect(sent(server)).toEqual([
        {
          method: "PUT",
          path: "/image-builders/main",
          // The first one is where the images that choose no server are built.
          body: { cpus: 4, memoryMb: 8192, atOnce: 1, cacheGb: 20, mirror: null, isDefault: true },
        },
      ]),
    );
    // What it does is followed, line by line.
    expect(await screen.findByText(/Starting the builder/)).toBeTruthy();
  });
});

describe("where the images of Docker Hub come from", () => {
  it("is only asked when a registry other than Docker Hub could give them", async () => {
    installFakeServer({
      "GET /image-builders": { items: [] },
      "GET /image-destinations": { items: [registryOf()] },
    });
    renderApp(PAGE);
    fireEvent.click(await screen.findByRole("button", { name: "Let a server build" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Let a server build" }));
    expect(await dialog.findByRole("spinbutton", { name: "Cores" })).toBeTruthy();
    expect(dialog.queryByRole("combobox", { name: "Where Docker Hub images come from first" })).toBeNull();
  });
});

describe("the registries", () => {
  it("adds one, whose password is sent once and never shown", async () => {
    const server = installFakeServer({
      "GET /image-builders": { items: [] },
      "GET /image-destinations": { items: [] },
      "POST /image-destinations": withStatus(201, registryOf()),
    });
    renderApp(PAGE);
    fireEvent.click(await screen.findByRole("button", { name: "Add a registry" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add a registry" }));
    fireEvent.click(dialog.getByRole("button", { name: "Add it" }));
    expect(await dialog.findByText("Enter the password or the token.")).toBeTruthy();

    fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), { target: { value: "Docker Hub" } });
    fireEvent.change(dialog.getByRole("textbox", { name: "Account" }), { target: { value: "team" } });
    fireEvent.change(dialog.getByLabelText("Password or access token"), {
      target: { value: "Kq7-vTz2-Lm9x" },
    });
    server.set({ "GET /image-destinations": { items: [registryOf()] } });
    fireEvent.click(dialog.getByRole("button", { name: "Add it" }));
    expect(await screen.findByText("Registry added")).toBeTruthy();
    expect(sent(server)[0]?.body).toEqual({
      name: "Docker Hub",
      address: "docker.io",
      username: "team",
      password: "Kq7-vTz2-Lm9x",
    });
    expect(await screen.findByText("team @ docker.io")).toBeTruthy();
    expect(document.body.textContent).not.toContain("Kq7-vTz2-Lm9x");
  });

  it("keeps the password when only the name changes, and tells how a check went", async () => {
    const refused = registryOf({
      problem: { code: "registry_access", message: "Refused", params: { registry: "docker.io" } },
    });
    const server = installFakeServer({
      "GET /image-builders": { items: [] },
      "GET /image-destinations": { items: [registryOf()] },
      "PUT /image-destinations/d1": registryOf({ name: "Hub" }),
      "POST /image-destinations/d1/check": refused,
    });
    renderApp(PAGE);
    fireEvent.click(await screen.findByRole("button", { name: "Check" }));
    server.set({ "GET /image-destinations": { items: [refused] } });
    expect(await screen.findByText("Docker Hub can't be used")).toBeTruthy();
    expect(await screen.findByText("docker.io refused the panel's account.")).toBeTruthy();

    fireEvent.keyDown(screen.getByRole("button", { name: "Actions for Docker Hub" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Change" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Change Docker Hub" }));
    fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), { target: { value: "Hub" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent(server).at(-1)?.method).toBe("PUT"));
    expect(sent(server).at(-1)?.body).toEqual({ name: "Hub", address: "docker.io", username: "team" });
  });
});
