// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type { LastEnd, ServiceDetail } from "@opsifier/contract";
import { screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { installFakeServer, renderApp, resetApp } from "../../testing/appHarness";

afterEach(resetApp);

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const detail = (overrides: Partial<ServiceDetail>): ServiceDetail => ({
  projectName: "shop",
  name: "web",
  type: "app",
  status: "failing",
  replicas: { running: 0, desired: 1 },
  activeAction: null,
  runtimeUncertain: null,
  wake: ["succeeded"],
  lastDeployedAt: ago(600),
  createdAt: ago(600),
  source: { type: "image", image: "web:1", username: null, hasPassword: false },
  notes: "",
  notesHidden: false,
  stopped: false,
  primaryUrl: null,
  pendingChanges: false,
  answering: null,
  ...overrides,
});

const end = (overrides: Partial<LastEnd> = {}): LastEnd => ({
  reason: "error",
  at: ago(5),
  exitCode: 1,
  memoryLimitBytes: null,
  shortOfMemory: false,
  command: null,
  said: null,
  again: false,
  ...overrides,
});

function show(service: Partial<ServiceDetail>) {
  installFakeServer({
    "GET /projects": { projects: [{ name: "shop", createdAt: ago(900), services: [] }] },
    "GET /projects/shop/services/web": detail(service),
  });
  renderApp("/projects/shop/app/web/environment");
}

describe("why a service ended", () => {
  it("is said on every tab, with the way to put it right", async () => {
    show({
      lastEnd: end({
        reason: "memory_limit",
        exitCode: 137,
        memoryLimitBytes: 64 * 1024 * 1024,
        again: true,
      }),
    });

    expect(await screen.findByText("web keeps ending")).toBeTruthy();
    expect(screen.getByText(/It was stopped for lack of memory: it may use 64 MB\./)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open Resources" }).getAttribute("href")).toBe(
      "/projects/shop/app/web/resources",
    );
  });

  it.each<[string, Partial<LastEnd>, RegExp, string | null]>([
    ["the server's memory", { reason: "server_memory" }, /The server ran out of memory/, null],
    ["its health check", { reason: "unhealthy" }, /Its health check failed too many times/, null],
    ["a command", { reason: "no_command", command: "serve" }, /serve isn't in its image/, "Open Advanced"],
    [
      "an unknown command",
      { reason: "no_command" },
      /or a library that one needs, isn't in/,
      "Open Advanced",
    ],
    ["a file", { reason: "not_executable", command: "/run.sh" }, /\/run\.sh can't be run: that file/, null],
    ["an unknown file", { reason: "not_executable" }, /A command it runs can't be run/, null],
    ["the processor", { reason: "processor" }, /an instruction the processor refused/, null],
    ["nothing", { reason: "finished", exitCode: 0 }, /without an error\. A server that restarts stops/, null],
    ["Docker's words", { reason: "refused", said: "no such mount" }, /not start it: no such mount/, null],
    ["Docker's silence", { reason: "refused" }, /and doesn't say why/, null],
    ["an error", { exitCode: 3 }, /ended with an error, code 3\. Its logs say why/, null],
    ["an unknown error", { exitCode: null }, /ended with an error\. Its logs say why/, null],
    [
      "a program it lost",
      { shortOfMemory: true },
      /Its logs say why\. Linux had stopped one/,
      "Open Resources",
    ],
  ])("names %s", async (_, overrides, said, link) => {
    show({ lastEnd: end(overrides) });

    expect(await screen.findByText("web ended 5 minutes ago")).toBeTruthy();
    expect(screen.getByText(said)).toBeTruthy();
    expect(screen.queryByRole("link", { name: /^Open/ })?.textContent ?? null).toBe(link);
  });

  it("says that it runs again", async () => {
    show({
      status: "running",
      replicas: { running: 1, desired: 1 },
      lastEnd: end({ reason: "unhealthy", at: ago(180) }),
    });
    expect(await screen.findByText("web ended 3 hours ago, and runs again")).toBeTruthy();
  });

  it("asks for another start command of an app that keeps coming to its end", async () => {
    show({ lastEnd: end({ reason: "finished", exitCode: 0, again: true }) });
    expect(await screen.findByText("web keeps ending")).toBeTruthy();
    expect(screen.getByText(/give it a start command that does/)).toBeTruthy();
    expect(screen.queryByText(/A server that restarts/)).toBeNull();
    expect(screen.getByRole("link", { name: "Open Advanced" })).toBeTruthy();
  });

  it("doesn't say of one that never ran that it ended", async () => {
    show({ lastEnd: end({ reason: "refused", exitCode: null, said: "no suitable node" }) });
    expect(await screen.findByText("web can't start")).toBeTruthy();
    expect(screen.getByText(/Docker could not start it: no suitable node/)).toBeTruthy();
  });

  it("doesn't say that it can't start of one that does at last", async () => {
    show({
      status: "running",
      replicas: { running: 1, desired: 1 },
      lastEnd: end({ reason: "refused", exitCode: null, said: "no such mount", again: true }),
    });
    expect(await screen.findByText("web had trouble starting, and runs now")).toBeTruthy();
  });

  it("speaks of the whole service when none of its containers runs", async () => {
    show({ replicas: { running: 0, desired: 3 }, lastEnd: end({ again: true }) });
    expect(await screen.findByText("web keeps ending")).toBeTruthy();
  });

  it.each<[number, Partial<LastEnd>, string]>([
    [2, {}, "One of web's containers ended 5 minutes ago"],
    [3, {}, "One of web's containers ended 5 minutes ago, and runs again"],
    [2, { again: true }, "One of web's containers keeps ending"],
    [2, { reason: "refused", exitCode: null }, "One of web's containers can't start"],
  ])("doesn't take one container of three for the whole of it: %i run", async (running, more, title) => {
    show({ status: "running", replicas: { running, desired: 3 }, lastEnd: end(more) });
    expect(await screen.findByText(title)).toBeTruthy();
  });

  it("isn't read aloud again every few seconds", async () => {
    show({ lastEnd: end({ at: ago(0.2) }) });
    expect(await screen.findByText("web ended less than a minute ago")).toBeTruthy();
  });

  it("only leads to a section its type has", async () => {
    installFakeServer({
      "GET /projects": { projects: [{ name: "shop", createdAt: ago(900), services: [] }] },
      "GET /projects/shop/services/web": detail({
        type: "box",
        lastEnd: end({ reason: "finished", again: true }),
      }),
    });
    renderApp("/projects/shop/box/web");
    expect(await screen.findByText(/came to its end, without an error/)).toBeTruthy();
    expect(screen.queryByText(/start command/)).toBeNull();
    expect(screen.queryByRole("link", { name: /^Open/ })).toBeNull();
  });

  it("waits for a deployment under way, which ends programs too", async () => {
    show({ lastEnd: end(), activeAction: { id: "a1", type: "service.deploy" } });
    expect(await screen.findByRole("link", { name: "Resources" })).toBeTruthy();
    expect(screen.queryByText(/^web ended/)).toBeNull();
  });

  it("is said beside a deployment that did not finish", async () => {
    show({ runtimeUncertain: "interrupted", lastEnd: end() });
    expect(await screen.findByText("A deployment did not finish")).toBeTruthy();
    expect(screen.getByText("web ended 5 minutes ago")).toBeTruthy();
  });
});
