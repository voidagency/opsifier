// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type { ActionEntry, ProjectSummary } from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { installFakeServer, renderApp, resetApp } from "../../testing/appHarness";
import { suggestedCopyName } from "./api";

afterEach(resetApp);

const project = (name: string): ProjectSummary => ({
  name,
  createdAt: "2026-01-01T00:00:00.000Z",
  expiry: null,
  services: [],
});

const started: ActionEntry = {
  id: "a1",
  type: "project.duplicate",
  title: "Duplicate shop as shop-copy",
  status: "queued",
  phase: null,
  projectName: "shop-copy",
  serviceName: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  startedAt: null,
  finishedAt: null,
  error: null,
  hasLog: false,
  actorEmail: null,
  origin: "session",
  originDetail: null,
};

const routes = {
  "GET /projects": { projects: [project("shop")] },
  "GET /projects/shop": project("shop"),
  "GET /projects/shop-copy": project("shop-copy"),
  "POST /projects/shop/duplicate": started,
};

describe("duplicating a project", () => {
  it("offers a copy name that follows the rules", () => {
    expect(suggestedCopyName("shop")).toBe("shop-copy");
    expect(suggestedCopyName("a".repeat(40))).toHaveLength(40);
  });

  it("copies the data and deploys by default, then opens the copy", async () => {
    const server = installFakeServer(routes);
    const app = renderApp("/projects/shop/settings");

    fireEvent.click(await screen.findByRole("button", { name: "Duplicate this project" }));
    const dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByLabelText("Name of the copy") as HTMLInputElement).value).toBe("shop-copy");
    fireEvent.click(within(dialog).getByRole("button", { name: "Duplicate" }));

    await waitFor(() => expect(server.calls.some((call) => call.method === "POST")).toBe(true));
    expect(server.calls.find((call) => call.method === "POST")?.body).toEqual({
      name: "shop-copy",
      data: "copy",
      deploy: true,
    });
    await waitFor(() => expect(app.location()).toBe("/projects/shop-copy"));
  });

  it("can take the settings only, and leave the copy stopped", async () => {
    const server = installFakeServer(routes);
    renderApp("/projects/shop/settings");

    fireEvent.click(await screen.findByRole("button", { name: "Duplicate this project" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Settings only" }));
    expect(within(dialog).getByText("The copy's databases and volumes start empty.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("switch", { name: /Deploy the copy/ }));
    fireEvent.click(within(dialog).getByRole("switch", { name: /Hold the mail of this copy/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Duplicate" }));

    await waitFor(() => expect(server.calls.some((call) => call.method === "POST")).toBe(true));
    expect(server.calls.find((call) => call.method === "POST")?.body).toMatchObject({
      data: "none",
      deploy: false,
      holdMail: true,
    });
  });

  it("refuses a name the server would refuse, before sending anything", async () => {
    const server = installFakeServer(routes);
    renderApp("/projects/shop/settings");

    fireEvent.click(await screen.findByRole("button", { name: "Duplicate this project" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Name of the copy"), { target: { value: "Shop Copy" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Duplicate" }));

    expect(await within(dialog).findByText(/Use lowercase letters, digits and dashes/)).toBeTruthy();
    expect(server.calls.some((call) => call.method === "POST")).toBe(false);
  });
});
