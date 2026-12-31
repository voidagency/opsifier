// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type { PipelineRefusal, PipelineService, PipelineSettings, ProjectPipeline } from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type FakeRoute,
  installFakeServer,
  renderApp,
  resetApp,
  SIGNED_IN,
  withStatus,
} from "../../testing/appHarness";

afterEach(resetApp);

const settings = (more: Partial<PipelineSettings> = {}): PipelineSettings => ({
  on: false,
  quietHours: null,
  quietNow: false,
  changedBy: null,
  changedAt: null,
  projects: [],
  ...more,
});
const pipeline = (more: Partial<ProjectPipeline> = {}): ProjectPipeline => ({
  projectName: "shop",
  panelOn: true,
  on: true,
  stop: null,
  quietNow: false,
  changedBy: null,
  changedAt: null,
  services: [
    {
      serviceName: "db",
      node: null,
      environment: "production",
      changedBy: "admin@example.com",
      changedAt: "2026-01-02T10:00:00.000Z",
      image: null,
      refusals: ["production"],
    },
    {
      serviceName: "web",
      node: null,
      environment: null,
      changedBy: null,
      changedAt: null,
      image: "app",
      refusals: ["environment_not_set"],
    },
  ],
  ...more,
});
const shop = { name: "shop", createdAt: "2026-01-01T00:00:00.000Z", services: [] };
const pages = (routes: FakeRoute): FakeRoute => ({
  "GET /projects": { projects: [shop] },
  "GET /projects/shop": shop,
  "GET /projects/shop/env": { names: [] },
  "GET /pipeline": settings(),
  ...routes,
});
const isOn = (name: string) => screen.getByRole("switch", { name }).getAttribute("aria-checked") === "true";

describe("the settings of delivery pipelines", () => {
  const PAGE = "/settings/server/pipelines";
  const SWITCH = "Let delivery pipelines act on this panel";

  it("starts off, and offers working hours to begin with", async () => {
    const saved = settings({
      on: true,
      changedBy: "admin@example.com",
      changedAt: "2026-01-02T10:00:00.000Z",
    });
    let current = settings();
    const save = () => {
      current = saved;
      return current;
    };
    const server = installFakeServer(pages({ "GET /pipeline": () => current, "PUT /pipeline": save }));
    renderApp(PAGE);

    fireEvent.click(await screen.findByRole("switch", { name: SWITCH }));
    expect(isOn("Not while people are at work")).toBe(true);
    const on = (day: string) => (screen.getByRole("checkbox", { name: day }) as HTMLInputElement).checked;
    expect(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].filter(on)).toEqual([
      "Mon",
      "Tue",
      "Wed",
      "Thu",
      "Fri",
    ]);
    fireEvent.change(screen.getByLabelText("Time zone"), { target: { value: "Europe/Paris" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Sat" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(server.calls.find(({ method }) => method === "PUT")?.body).toEqual({
        on: true,
        quietHours: { days: [1, 2, 3, 4, 5, 6], from: "08:00", to: "19:00", timeZone: "Europe/Paris" },
      }),
    );
    expect(await screen.findByText(/Changed by admin@example.com/)).toBeTruthy();
  });

  it("says what is wrong with the hours before it asks anything", async () => {
    const server = installFakeServer(pages({}));
    renderApp(PAGE);
    fireEvent.change(await screen.findByLabelText("Time zone"), { target: { value: "Mars/Base" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "08:00" } });
    for (const day of ["Mon", "Tue", "Wed", "Thu", "Fri"]) {
      fireEvent.click(screen.getByRole("checkbox", { name: day }));
    }
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Pick at least one day.")).toBeTruthy();
    expect(screen.getByText("This time zone is not known.")).toBeTruthy();
    expect(server.calls.some(({ method }) => method === "PUT")).toBe(false);
  });

  it("lets them act at any hour when somebody says so, and tells of each project", async () => {
    const stop = {
      reason: "reverted",
      serviceName: "web",
      actionId: "a1",
      at: "2026-01-02T10:00:00.000Z",
    } as const;
    const server = installFakeServer(
      pages({
        "GET /pipeline": settings({
          on: true,
          quietNow: true,
          quietHours: { days: [1], from: "08:00", to: "19:00", timeZone: "UTC" },
          changedAt: "2026-01-02T10:00:00.000Z",
          changedBy: "admin@example.com",
          projects: [
            { projectName: "bank", on: false, stop: null, staging: [], production: ["site"] },
            { projectName: "shop", on: true, stop, staging: ["web"], production: [] },
          ],
        }),
        "PUT /pipeline": settings({ on: true }),
      }),
    );
    renderApp(PAGE);
    expect(await screen.findByText("It is one of those hours now: pipelines wait.")).toBeTruthy();
    const rows = within(await screen.findByRole("region", { name: "Projects" })).getAllByRole("row");
    expect(
      rows.slice(1).map((row) =>
        within(row)
          .getAllByRole("cell")
          .map((cell) => cell.textContent),
      ),
    ).toEqual([
      ["bank", "Off", "None", "site"],
      ["shop", "Stopped", "web", "None"],
    ]);
    expect(
      within(rows[2] as HTMLElement)
        .getByRole("link", { name: "shop" })
        .getAttribute("href"),
    ).toBe("/projects/shop/settings#pipeline");
    fireEvent.click(screen.getByRole("switch", { name: "Not while people are at work" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(server.calls.find(({ method }) => method === "PUT")?.body).toEqual({ quietHours: null }),
    );
  });

  it("saves what was changed on this page and nothing else, which somebody may have changed since", async () => {
    let current = settings({
      on: true,
      quietHours: { days: [1, 2], from: "08:00", to: "19:00", timeZone: "UTC" },
      changedAt: "2026-01-02T10:00:00.000Z",
      changedBy: "admin@example.com",
    });
    const server = installFakeServer(
      pages({ "GET /pipeline": () => current, "PUT /pipeline": () => current }),
    );
    const sent = () => server.calls.filter(({ method }) => method === "PUT").map(({ body }) => body);
    renderApp(PAGE);
    await screen.findByText(/Changed by admin@example.com/);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Nothing to save")).toBeTruthy();
    expect(sent()).toEqual([]);

    // Somebody turns them off from another computer, and this page is still as it was read.
    current = { ...current, on: false, changedBy: "mia@example.com" };
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "20:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(sent()).toEqual([{ quietHours: { days: [1, 2], from: "08:00", to: "20:00", timeZone: "UTC" } }]),
    );
    expect(await screen.findByText(/Changed by mia@example.com/)).toBeTruthy();
    expect(isOn(SWITCH)).toBe(false);
  });

  it("does not say that they act in a project while the whole panel is off", async () => {
    installFakeServer(
      pages({
        "GET /pipeline": settings({
          projects: [{ projectName: "shop", on: true, stop: null, staging: ["web"], production: [] }],
        }),
      }),
    );
    renderApp(PAGE);
    const projects = within(await screen.findByRole("region", { name: "Projects" }));
    expect(projects.getByText("On here, off on the panel")).toBeTruthy();
  });
});

describe("the delivery pipeline of a project", () => {
  const SWITCH = "Let delivery pipelines act in this project";
  const section = async () =>
    within(
      (await screen.findByRole("heading", { name: "Delivery pipeline" })).closest("section") as HTMLElement,
    );

  it("says what each service is for, and what holds a pipeline back", async () => {
    const declared = pipeline();
    const web = {
      ...(declared.services[1] as (typeof declared.services)[0]),
      environment: "staging" as const,
    };
    const server = installFakeServer(
      pages({
        "GET /projects/shop/pipeline": pipeline(),
        "PUT /projects/shop/pipeline/services/web": {
          ...declared,
          services: [declared.services[0], { ...web, refusals: [] }],
        },
      }),
    );
    renderApp("/projects/shop/settings");
    const page = await section();
    const list = within(await page.findByRole("list", { name: "What each service is for" }));
    expect(list.getByText(/In production: no program changes it, nor does the command line/)).toBeTruthy();
    expect(
      list.getByText(/Nobody has said what it is for. This project has something in production/),
    ).toBeTruthy();

    const choice = list.getByRole("combobox", { name: "Environment of web" });
    expect(choice.textContent).toBe("Not declared");
    fireEvent.keyDown(choice, { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: "Staging" }));
    await waitFor(() =>
      expect(server.calls.find(({ method }) => method === "PUT")).toMatchObject({
        path: "/projects/shop/pipeline/services/web",
        body: { environment: "staging" },
      }),
    );
  });

  it("says of a service in staging whether a pipeline has an image to ask for, unless it can't be told", async () => {
    const [, web] = pipeline().services;
    const staging = { ...(web as typeof web & object), environment: "staging" as const, image: null };
    installFakeServer(
      pages({
        "GET /projects/shop/pipeline": pipeline({
          services: [
            { ...staging, serviceName: "far", refusals: ["server_unreachable"] },
            { ...staging, serviceName: "site", image: "app", refusals: [] },
            { ...staging, refusals: [] },
          ],
        }),
      }),
    );
    renderApp("/projects/shop/settings");
    const page = await section();
    const list = within(await page.findByRole("list", { name: "What each service is for" }));
    expect(list.getAllByText(/No image is built for it in this project/)).toHaveLength(1);
    expect(list.getAllByText("Its image, app, is built in this project.")).toHaveLength(1);
  });

  it("asks somebody to look before it goes on, once the panel stopped it", async () => {
    const stop = {
      reason: "reverted",
      serviceName: "web",
      actionId: "a1",
      at: "2026-01-02T10:00:00.000Z",
    } as const;
    const [, web] = pipeline().services as [PipelineService, PipelineService];
    const held: PipelineService = { ...web, environment: "staging", refusals: ["automation_off"] };
    const server = installFakeServer(
      pages({
        "GET /projects/shop/pipeline": pipeline({ stop, services: [held] }),
        "PUT /projects/shop/pipeline": pipeline(),
      }),
    );
    renderApp("/projects/shop/settings");
    const page = await section();
    expect(await page.findByText("The panel stopped the pipelines of this project")).toBeTruthy();
    expect(page.getByText(/a version put in place on web by a pipeline did not hold/)).toBeTruthy();
    expect(page.getByText("Pipelines may act on it, once they may in the project.")).toBeTruthy();
    expect(page.getByRole("button", { name: "See what happened" })).toBeTruthy();
    fireEvent.click(page.getByRole("button", { name: "I looked: turn them on again" }));
    await waitFor(() =>
      expect(server.calls.find(({ method }) => method === "PUT")).toMatchObject({
        path: "/projects/shop/pipeline",
        body: { on: true },
      }),
    );
  });

  it("says once for all of them that another version is being put in place", async () => {
    const [db, web] = pipeline().services as [PipelineService, PipelineService];
    const held: PipelineRefusal[] = ["deployment_under_way"];
    installFakeServer(
      pages({
        "GET /projects/shop/pipeline": pipeline({
          services: [
            { ...db, environment: "staging", refusals: held },
            { ...web, refusals: ["environment_not_set", ...held] },
          ],
        }),
      }),
    );
    renderApp("/projects/shop/settings");
    const page = await section();
    expect(await page.findByText(/pipelines wait for it to end/)).toBeTruthy();
    const list = within(page.getByRole("list", { name: "What each service is for" }));
    expect(list.getByText("Pipelines may act on it.")).toBeTruthy();
    expect(list.getByText("Nobody has said what it is for: no pipeline touches it.")).toBeTruthy();
  });

  it("says that the whole panel is off, and what the panel refused", async () => {
    installFakeServer(
      pages({
        "GET /projects/shop/pipeline": pipeline({ panelOn: false }),
        "PUT /projects/shop/pipeline": withStatus(403, {
          error: { code: "browser_required", message: "Only from the panel's pages." },
        }),
      }),
    );
    renderApp("/projects/shop/settings");
    const page = await section();
    expect(await page.findByText("Delivery pipelines are off on this panel")).toBeTruthy();
    expect(page.getByRole("link", { name: "Turn them on in the settings" }).getAttribute("href")).toBe(
      "/settings/server/pipelines",
    );
    fireEvent.click(page.getByRole("switch", { name: SWITCH }));
    expect(await page.findByRole("alert")).toBeTruthy();
  });

  it("stays where a link leads while the page above it is still arriving, until somebody moves it", async () => {
    let grows = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        private readonly seen = new Set<Element>();
        constructor(private readonly told: () => void) {}
        observe(element: Element) {
          this.seen.add(element);
          if (element.id === "pipeline") {
            grows = () => this.seen.size > 0 && this.told();
          }
        }
        unobserve() {}
        disconnect() {
          this.seen.clear();
        }
      },
    );
    const shown = vi.spyOn(window.HTMLElement.prototype, "scrollIntoView");
    const times = () =>
      shown.mock.contexts.filter((element) => (element as Element).id === "pipeline").length;
    try {
      installFakeServer(pages({ "GET /projects/shop/pipeline": pipeline() }));
      renderApp("/projects/shop/settings#pipeline");
      await screen.findByText("What each service is for");
      const before = times();
      grows();
      expect(times()).toBe(before + 1);
      fireEvent.wheel(window);
      grows();
      expect(times()).toBe(before + 1);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("is only read by whoever is not an administrator", async () => {
    installFakeServer(
      pages({
        "GET /auth/session": { ...SIGNED_IN, user: { ...SIGNED_IN.user, role: "member", hostAdmin: false } },
        "GET /projects/shop/pipeline": pipeline({ panelOn: false }),
      }),
    );
    renderApp("/projects/shop/settings");
    const page = await section();
    expect(await page.findByText("Delivery pipelines may act in this project.")).toBeTruthy();
    expect(page.getByText("Only an administrator can turn them on.")).toBeTruthy();
    expect(page.queryByRole("switch")).toBeNull();
    expect(page.queryByRole("combobox")).toBeNull();
    expect(page.getByText("Production")).toBeTruthy();
  });
});

describe("the key of a delivery pipeline", () => {
  it("is made for the projects it names, and shows for what it is", async () => {
    const key = {
      id: "k1",
      name: "courier",
      prefix: "ops_abc",
      level: "write",
      pipeline: true,
      projects: ["shop"],
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: null,
      expiresAt: "2999-01-01T00:00:00.000Z",
    };
    const server = installFakeServer(
      pages({
        "GET /me/api-keys": { keys: [key] },
        "POST /me/api-keys": { ...key, token: "ops_abc_secret" },
      }),
    );
    renderApp("/settings/user/api-keys");
    const row = (await screen.findByText("courier")).closest("tr") as HTMLElement;
    expect(within(row).getByText("Delivery pipeline")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "New key" }));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Name"), { target: { value: "courier" } });
    fireEvent.click(dialog.getByRole("button", { name: "Delivery pipeline" }));
    expect(dialog.getByText(/never touches what is in production/)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Create key" }));
    expect(await dialog.findByText("Pick at least one project.")).toBeTruthy();
    expect(server.calls.some(({ method }) => method === "POST")).toBe(false);

    fireEvent.click(await dialog.findByRole("checkbox", { name: "shop" }));
    fireEvent.click(dialog.getByRole("button", { name: "Create key" }));
    await waitFor(() =>
      expect(server.calls.find(({ method }) => method === "POST")?.body).toEqual({
        name: "courier",
        pipeline: true,
        expiresInDays: 90,
        projects: ["shop"],
      }),
    );
  });
});
