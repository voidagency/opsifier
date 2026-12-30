// @vitest-environment jsdom
import "../../../../testing/browser-stubs";
import type { ImagesToPull, ServiceDetail, ServiceSource, TagsToPull } from "@opsifier/contract";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeRoute,
  installFakeServer,
  renderApp,
  resetApp,
  withStatus,
} from "../../../../testing/appHarness";
import { addressIn, readImage } from "../../../registry/projects/reference";

afterEach(resetApp);

const SOURCE = "/projects/shop/services/web/source";
const TO_PULL = "/projects/shop/images-to-pull";
const ADDRESS = "registry.example.com";
const SITE = `${ADDRESS}/team/site`;
const LONG_AGO = "2026-01-01T00:00:00.000Z";
const MB = 1024 * 1024;

const image = (written: string, username: string | null = null): ServiceSource => ({
  type: "image",
  image: written,
  username,
  hasPassword: username !== null,
});

const detail = (source: ServiceSource | null): ServiceDetail => ({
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
  source,
  notes: "",
  notesHidden: false,
  stopped: false,
  primaryUrl: null,
  pendingChanges: false,
  answering: null,
});

const offer = (overrides: Partial<ImagesToPull> = {}): ImagesToPull => ({
  images: [
    { image: SITE, newestTag: "v2", pushedAt: LONG_AGO },
    { image: `${ADDRESS}/team/worker`, newestTag: "v7", pushedAt: LONG_AGO },
  ],
  page: 1,
  found: 2,
  total: 2,
  partial: false,
  registries: [{ address: ADDRESS, state: "answering", project: "tools", service: "images" }],
  ...overrides,
});

const versions = (names: string[], overrides: Partial<TagsToPull> = {}): TagsToPull => ({
  image: SITE,
  tags: names.map((tag, index) => ({
    tag,
    digest: `sha256:${String(index).repeat(64)}`,
    bytes: 64 * MB,
    pushedAt: LONG_AGO,
    platforms: ["linux/amd64", "linux/arm64"],
  })),
  page: 1,
  found: names.length,
  total: names.length,
  ...overrides,
});

async function open(source: ServiceSource | null, extra: FakeRoute = {}) {
  const server = installFakeServer({
    "GET /projects": { projects: [{ name: "shop", createdAt: LONG_AGO, services: [] }] },
    "GET /projects/shop/services/web": detail(source),
    [`GET ${SOURCE}`]: { source, build: null, sshPublicKey: null, sshKey: null, githubConfigured: false },
    [`GET ${TO_PULL}`]: offer(),
    [`GET ${TO_PULL}/tags`]: versions(["v2", "v1"]),
    ...extra,
  });
  renderApp(source === null ? "/projects/shop/app/web/init/source" : "/projects/shop/app/web/source");
  const field = (await screen.findByLabelText("Image")) as HTMLInputElement;
  return { server, field };
}

const saved = (server: ReturnType<typeof installFakeServer>) =>
  server.calls.find(({ method, path }) => method === "PUT" && path === SOURCE)?.body;
const version = (name: string) => screen.findByRole("radio", { name });

describe("an image of a registry of this panel", () => {
  it("is chosen from a list, then its version, with nothing else to type", async () => {
    const { server, field } = await open(null, { [`PUT ${SOURCE}`]: image(`${SITE}:v1`) });
    fireEvent.focus(field);
    // Its address says nothing here: there is only one registry.
    fireEvent.click(await screen.findByRole("option", { name: /^team\/site/ }));

    // The newest is chosen to start with.
    expect(field.value).toBe(`${SITE}:v2`);
    expect(((await version("v2")) as HTMLInputElement).checked).toBe(true);
    expect(await screen.findByText("This project can take it with no password.")).toBeTruthy();
    expect(screen.queryByLabelText(/Registry username/)).toBeNull();

    fireEvent.click(await version("v1"));
    expect(field.value).toBe(`${SITE}:v1`);
    fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));
    await waitFor(() => expect(saved(server)).toEqual({ image: `${SITE}:v1`, username: "" }));
  });

  it("shows its versions with their size, and the older ones when asked", async () => {
    const pages: Record<string, TagsToPull> = {
      "1": versions(["v3", "v2"], { found: 3, total: 3 }),
      "2": versions(["v1"], { page: 2, found: 3, total: 3 }),
    };
    await open(image(`${SITE}:v3`), {
      [`GET ${TO_PULL}/tags`]: (_: unknown, url: URL) => pages[url.searchParams.get("page") ?? ""],
    });

    expect(((await version("v3")) as HTMLInputElement).checked).toBe(true);
    expect(screen.getAllByText("64 MB")).toHaveLength(2);
    expect(screen.getAllByText("amd64, arm64")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Show older versions" }));
    expect(await version("v1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show older versions" })).toBeNull();
  });

  it("is searched for by what is typed, without its version", async () => {
    const asked: Array<string | null> = [];
    const { field } = await open(null, {
      [`GET ${TO_PULL}`]: (_: unknown, url: URL) => {
        asked.push(url.searchParams.get("search"));
        return offer({ found: 90 });
      },
    });
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: "team/si" } });
    fireEvent.change(field, { target: { value: "team/site:v" } });

    expect(await screen.findByText(/More images match/)).toBeTruthy();
    await waitFor(() => expect(asked).toEqual(["", "team/site"]));
  });

  it("can still be given a username and a password", async () => {
    const { server } = await open(image(`${SITE}:v2`), { [`PUT ${SOURCE}`]: image(`${SITE}:v2`, "build") });
    fireEvent.click(await screen.findByRole("button", { name: "Use a username and a password" }));
    fireEvent.change(screen.getByLabelText(/Registry username/), { target: { value: "build" } });
    fireEvent.change(screen.getByLabelText(/Registry password/), { target: { value: "typed" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(saved(server)).toEqual({ image: `${SITE}:v2`, username: "build", password: "typed" }),
    );
  });

  it("says that the password it has is not needed, and drops it with another image", async () => {
    const { server, field } = await open(image(`${SITE}:v2`, "build"), {
      [`PUT ${SOURCE}`]: image(`${ADDRESS}/team/worker:v7`),
    });
    expect(await screen.findByText(/Clear the username and save to do without/)).toBeTruthy();
    expect((screen.getByLabelText(/Registry username/) as HTMLInputElement).value).toBe("build");

    fireEvent.focus(field);
    fireEvent.click(await screen.findByRole("option", { name: /^team\/worker/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saved(server)).toEqual({ image: `${ADDRESS}/team/worker:v7`, username: "" }));
  });

  it("asks for a password when the project can't take it", async () => {
    const message = "It is not open to this project.";
    const params = { registry: `tools/images (${ADDRESS})`, image: "private/app", project: "shop" };
    const { field } = await open(null, {
      [`GET ${TO_PULL}/tags`]: withStatus(404, { error: { code: "not_found", message: "No." } }),
      [`PUT ${SOURCE}`]: withStatus(409, {
        error: { code: "image_not_shared", message, params, fields: { image: message } },
      }),
    });
    await screen.findByText(/Choose one of this panel's/);
    fireEvent.change(field, { target: { value: `${ADDRESS}/private/app:1` } });
    expect(await screen.findByText(/This project can't take an image of that name/)).toBeTruthy();
    expect(screen.getByLabelText(/Registry username/)).toBeTruthy();

    // Once it is refused, the field says why, and nothing else repeats it.
    fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));
    expect(await screen.findByText(/^tools\/images .* is a registry of this panel/)).toBeTruthy();
    expect(screen.queryByText(/This project can't take an image of that name/)).toBeNull();
  });

  it("has its address shown when two registries are open", async () => {
    const other = "other.example.com";
    const { field } = await open(null, {
      [`GET ${TO_PULL}`]: offer({
        images: [
          { image: SITE, newestTag: "v2", pushedAt: null },
          { image: `${other}/team/site`, newestTag: null, pushedAt: null },
        ],
        registries: [
          { address: ADDRESS, state: "answering", project: null, service: null },
          { address: other, state: "answering", project: null, service: null },
        ],
      }),
    });
    fireEvent.focus(field);
    fireEvent.click(await screen.findByRole("option", { name: `${other}/team/site` }));
    expect(field.value).toBe(`${other}/team/site`);
  });
});

describe("a registry that does not answer", () => {
  it.each([
    ["silent", /registry.example.com doesn't answer/],
    ["stopped", /registry.example.com is stopped/],
  ] as const)("keeps nobody from typing an image: %s", async (state, words) => {
    const { server, field } = await open(null, {
      [`GET ${TO_PULL}`]: offer({
        images: [],
        found: 0,
        total: 0,
        registries: [{ address: ADDRESS, state, project: null, service: null }],
      }),
      [`GET ${TO_PULL}/tags`]: withStatus(503, { error: { code: "registry_unreachable", message: "No." } }),
      [`PUT ${SOURCE}`]: image(`${SITE}:v2`),
    });
    expect(await screen.findByText(words)).toBeTruthy();
    fireEvent.change(field, { target: { value: `${SITE}:v2` } });
    expect(await screen.findByText("This project can take it with no password.")).toBeTruthy();
    expect(screen.queryByLabelText(/Registry username/)).toBeNull();
    // Said once, above.
    expect(screen.queryByText(/its versions can't be listed/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));
    await waitFor(() => expect(saved(server)).toEqual({ image: `${SITE}:v2`, username: "" }));
  });

  it("says so of its versions when it went quiet after the list was read", async () => {
    await open(image(`${SITE}:v2`), {
      [`GET ${TO_PULL}/tags`]: withStatus(503, { error: { code: "registry_unreachable", message: "No." } }),
    });
    expect(await screen.findByText(/its versions can't be listed/)).toBeTruthy();
  });

  it("is named by nothing more than what the project can see", async () => {
    await open(null, {
      [`GET ${TO_PULL}`]: offer({
        images: [],
        registries: [{ address: null, state: "no-address", project: null, service: null }],
      }),
    });
    expect(await screen.findByText(/^A registry of this panel has no address in HTTPS/)).toBeTruthy();
  });
});

describe("an image of any other registry", () => {
  it.each([
    ["nothing is open to the project", offer({ images: [], found: 0, total: 0, registries: [] })],
    ["the list can't be had", withStatus(500, { error: { code: "internal", message: "No." } })],
  ])("is typed as before when %s", async (_, answer) => {
    const { server, field } = await open(null, {
      [`GET ${TO_PULL}`]: answer,
      [`PUT ${SOURCE}`]: image("ghcr.io/owner/app:1.2"),
    });
    expect(screen.getByText(/^From any registry/)).toBeTruthy();
    fireEvent.change(field, { target: { value: "ghcr.io/owner/app:1.2" } });
    expect(screen.getByLabelText(/Registry username/)).toBeTruthy();
    expect(screen.queryByRole("radio")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));
    await waitFor(() => expect(saved(server)).toEqual({ image: "ghcr.io/owner/app:1.2", username: "" }));
  });
});

describe("the name an image is written with", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  it.each([
    ["nginx", { name: "nginx", tag: null, digest: null }, null],
    ["nginx:1.27", { name: "nginx", tag: "1.27", digest: null }, null],
    [`${SITE}:v2`, { name: SITE, tag: "v2", digest: null }, ADDRESS],
    [`${SITE}:v2@${digest}`, { name: SITE, tag: "v2", digest }, ADDRESS],
    [`${SITE}@${digest}`, { name: SITE, tag: null, digest }, ADDRESS],
    ["localhost:5000/app", { name: "localhost:5000/app", tag: null, digest: null }, "localhost:5000"],
    ["localhost:5000/app:2", { name: "localhost:5000/app", tag: "2", digest: null }, "localhost:5000"],
    ["", { name: "", tag: null, digest: null }, null],
  ])("%j is read", (written, read, address) => {
    expect(readImage(written)).toEqual(read);
    expect(addressIn(readImage(written))).toBe(address);
  });
});
