// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type { ProjectExpiry, ProjectSummary } from "@opsifier/contract";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { installFakeServer, renderApp, resetApp } from "../../testing/appHarness";

afterEach(resetApp);

const DAY = 24 * 60 * 60_000;

const expiry = (overrides: Partial<ProjectExpiry> = {}): ProjectExpiry => ({
  expiresAt: new Date(Date.now() + 3 * DAY).toISOString(),
  deleteVolumes: false,
  warnedAt: null,
  removing: false,
  blocked: null,
  ...overrides,
});

const project = (value: ProjectExpiry | null): ProjectSummary => ({
  name: "preview",
  createdAt: "2026-01-01T00:00:00.000Z",
  expiry: value,
  services: [],
});

const routes = (value: ProjectExpiry | null) => ({
  "GET /projects": { projects: [project(value)] },
  "GET /projects/preview": project(value),
});

describe("ephemeral projects", () => {
  it("says on the overview when a project goes", async () => {
    installFakeServer(routes(expiry()));
    renderApp("/");

    expect(await screen.findByText("Expires in 3 days")).toBeTruthy();
  });

  it("says nothing on a project that stays", async () => {
    installFakeServer(routes(null));
    renderApp("/");

    await screen.findByRole("link", { name: "preview" });
    expect(screen.queryByText(/^Expires/)).toBeNull();
  });

  it("shows a project being removed", async () => {
    installFakeServer(
      routes(expiry({ expiresAt: new Date(Date.now() - DAY).toISOString(), removing: true })),
    );
    renderApp("/projects/preview");

    expect(await screen.findByText("Being removed")).toBeTruthy();
  });

  it("makes a project ephemeral from its settings, volumes kept unless asked", async () => {
    const server = installFakeServer({
      ...routes(null),
      "PUT /projects/preview/expiry": (body: unknown) => project(expiry(body as Partial<ProjectExpiry>)),
    });
    renderApp("/projects/preview/settings");

    fireEvent.click(await screen.findByRole("button", { name: "Make it ephemeral" }));

    await waitFor(() => expect(server.calls.some((call) => call.method === "PUT")).toBe(true));
    const sent = server.calls.find((call) => call.method === "PUT")?.body as {
      expiresAt: string;
      deleteVolumes: boolean;
    };
    expect(sent.deleteVolumes).toBe(false);
    const days = (Date.parse(sent.expiresAt) - Date.now()) / DAY;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThan(7.1);
  });

  it("makes an ephemeral project stay", async () => {
    const server = installFakeServer({
      ...routes(expiry()),
      "DELETE /projects/preview/expiry": project(null),
    });
    renderApp("/projects/preview/settings");

    fireEvent.click(await screen.findByRole("button", { name: "Keep it" }));

    await waitFor(() =>
      expect(server.calls).toContainEqual(
        expect.objectContaining({ method: "DELETE", path: "/projects/preview/expiry" }),
      ),
    );
  });

  it("can create a project that is ephemeral from the start", async () => {
    const server = installFakeServer({
      "GET /projects": { projects: [] },
      "POST /projects": (body: unknown) => ({ ...project(expiry()), ...(body as object) }),
      "GET /projects/review": project(expiry()),
    });
    renderApp("/");

    fireEvent.click(await screen.findByRole("button", { name: "Create a project" }));
    fireEvent.change(await screen.findByLabelText("Project name"), { target: { value: "review" } });
    expect(screen.queryByRole("checkbox", { name: "Delete the volumes of its services too" })).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: "Ephemeral project" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Delete the volumes of its services too" }));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(server.calls.some((call) => call.method === "POST")).toBe(true));
    const sent = server.calls.find((call) => call.method === "POST")?.body as {
      name: string;
      expiry?: { expiresAt: string; deleteVolumes: boolean };
    };
    expect(sent.name).toBe("review");
    expect(sent.expiry?.deleteVolumes).toBe(true);
  });
});
