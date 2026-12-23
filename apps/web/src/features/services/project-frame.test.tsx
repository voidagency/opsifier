// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type { ServiceDetail, ServiceSummary } from "@opsifier/contract";
import { fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  expectLocation,
  type FakeRoute,
  installFakeServer,
  renderApp,
  resetApp,
} from "../../testing/appHarness";

vi.mock("../../ui/CodeEditor", () => ({
  CodeEditor: ({
    value,
    onChange,
    label,
  }: {
    value: string;
    onChange: (value: string) => void;
    label: string;
  }) => <textarea aria-label={label} value={value} onChange={(event) => onChange(event.target.value)} />,
}));

afterEach(resetApp);

const summary = (name: string, type = "app", more: Partial<ServiceSummary> = {}): ServiceSummary => ({
  projectName: "shop",
  name,
  type,
  status: "running",
  replicas: { running: 1, desired: 1 },
  activeAction: null,
  runtimeUncertain: null,
  wake: [],
  lastDeployedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  ...more,
});

const page = (service: ServiceSummary): ServiceDetail => ({
  ...service,
  source: { type: "image", image: "traefik/whoami:v1.10", username: null, hasPassword: false },
  notes: "",
  notesHidden: false,
  stopped: false,
  primaryUrl: null,
  pendingChanges: false,
  answering: null,
});

const project = (services: ServiceSummary[], extra: FakeRoute = {}): FakeRoute => ({
  "GET /projects": { projects: [{ name: "shop", createdAt: "2026-01-01T00:00:00.000Z", services }] },
  ...Object.fromEntries(
    services.map((service) => [`GET /projects/shop/services/${service.name}`, page(service)]),
  ),
  ...extra,
});

const siblings = () => screen.findByRole("navigation", { name: "Services of shop" });
const names = (list: HTMLElement) =>
  within(list)
    .getAllByRole("link")
    .map((link) => link.getAttribute("href"));

describe("the other services of a project, beside the page of one", () => {
  it("leads to the same section of another one, or to its first when it has none like it", async () => {
    installFakeServer(
      project([summary("web"), summary("db", "postgres"), summary("stack", "compose"), summary("api")]),
    );
    const app = renderApp("/projects/shop/app/web/environment");

    const list = await siblings();
    expect(names(list)).toEqual([
      "/projects/shop",
      "/projects/shop/app/api/environment",
      "/projects/shop/postgres/db",
      "/projects/shop/compose/stack/environment",
      "/projects/shop/app/web/environment",
      "/projects/shop/create",
    ]);
    expect(within(list).getByRole("link", { current: "page" }).textContent).toContain("web");

    fireEvent.click(within(list).getByRole("link", { name: /api/ }));
    await expectLocation(app, "/projects/shop/app/api/environment");
    expect(await screen.findByRole("heading", { level: 1, name: /api/ })).toBeTruthy();
    expect(within(await siblings()).getByRole("link", { current: "page" }).textContent).toContain("api");
  });

  it("says how each one is doing", async () => {
    installFakeServer(
      project([
        summary("web"),
        summary("api", "app", { status: "stopped", replicas: { running: 0, desired: 0 } }),
      ]),
    );
    renderApp("/projects/shop/app/web");

    const list = await siblings();
    expect(within(list).getByRole("img", { name: "Running" })).toBeTruthy();
    expect(within(list).getByRole("img", { name: "Stopped" })).toBeTruthy();
  });

  it("is not there for a service alone in its project", async () => {
    installFakeServer(project([summary("web")]));
    renderApp("/projects/shop/app/web");

    expect(await screen.findByRole("heading", { level: 1, name: /web/ })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Services of shop" })).toBeNull();
  });

  it("folds, and stays so", async () => {
    installFakeServer(project([summary("web"), summary("api")]));
    renderApp("/projects/shop/app/web");

    fireEvent.click(within(await siblings()).getByRole("button", { name: "Fold the list of services" }));
    expect(await screen.findByRole("button", { name: "Show the list of services" })).toBeTruthy();
    // Folded or not, each one keeps its name for whoever can't see the pictures.
    expect(within(await siblings()).getByRole("link", { name: /api/ })).toBeTruthy();
    expect(localStorage.getItem("opsifier.services")).toBe("folded");
  });

  it("puts them under the server they are on when there are several", async () => {
    installFakeServer(
      project([summary("web", "app", { node: "edge" }), summary("api"), summary("db", "postgres")]),
    );
    renderApp("/projects/shop/app/api");

    const items = within(await siblings()).getAllByRole("listitem");
    expect(items.map(({ textContent }) => textContent)).toEqual([
      "Main server",
      expect.stringContaining("api"),
      expect.stringContaining("db"),
      "edge",
      expect.stringContaining("web"),
    ]);
  });

  it("leaves nothing typed about one service on the page of the next", async () => {
    const env = (text: string) => ({ env: text, hidden: false, interpolation: false, names: [] });
    installFakeServer(
      project([summary("web"), summary("api")], {
        "GET /projects/shop/services/web/notes": { notes: "" },
        "GET /projects/shop/services/web/environment": env(""),
        "GET /projects/shop/services/api/environment": env(""),
      }),
    );
    const app = renderApp("/projects/shop/app/web/scripts");
    await screen.findByRole("heading", { level: 1, name: /web/ });
    const before = document.querySelector("h1");

    fireEvent.click(within(await siblings()).getByRole("link", { name: /api/ }));
    await expectLocation(app, "/projects/shop/app/api/scripts");
    await screen.findByRole("heading", { level: 1, name: /api/ });
    // Another page, not the same one told of another service: what it held went with it.
    expect(before?.isConnected).toBe(false);
  });
});
