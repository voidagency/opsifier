// @vitest-environment jsdom
import "../../testing/browser-stubs";
import { screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeRoute, installFakeServer, renderApp, resetApp } from "../../testing/appHarness";
import { detailOn, serviceOn, splitProject } from "../../testing/nodes";

afterEach(resetApp);

/** The pages of three services, of which somebody said what two are for. */
const routes: FakeRoute = {
  ...splitProject([serviceOn(null, "web"), serviceOn(null, "live"), serviceOn(null, "tool")]),
  "GET /projects/shop/services/web": detailOn(null, "web"),
  "GET /projects/shop/services/live": detailOn(null, "live"),
  "GET /projects/shop/services/tool": detailOn(null, "tool"),
  "GET /pipeline": {
    on: false,
    quietHours: null,
    quietNow: false,
    changedBy: null,
    changedAt: null,
    projects: [{ projectName: "shop", on: false, stop: null, staging: ["web"], production: ["live"] }],
  },
};

describe("the mark of what a service is for", () => {
  it.each([
    ["web", "Staging"],
    ["live", "Production"],
  ])("is on the pages of %s", async (service, mark) => {
    installFakeServer(routes);
    renderApp(`/projects/shop/app/${service}`);
    expect(await screen.findByText(mark)).toBeTruthy();
  });

  it("is not there as long as nobody has said it", async () => {
    const server = installFakeServer(routes);
    renderApp("/projects/shop/app/tool");
    expect(await screen.findByRole("heading", { name: /tool/ })).toBeTruthy();
    expect(server.calls.some(({ path }) => path === "/pipeline")).toBe(true);
    expect(screen.queryByText("Staging")).toBeNull();
    expect(screen.queryByText("Production")).toBeNull();
  });
});
