// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type { UpdateImageRequest } from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { expectLocation, installFakeServer, renderApp, resetApp, withStatus } from "../../testing/appHarness";
import { AS_OPERATOR, builderOf, COMMIT, entryOf, listOf, registryOf, settingsOf } from "./testing";

afterEach(resetApp);

const IMAGE = "/projects/shop/images/app";
const REFS = [
  { kind: "branch", name: "main", commit: COMMIT },
  { kind: "branch", name: "updates/2026-minor", commit: COMMIT },
  { kind: "tag", name: "v1.2.3", commit: COMMIT },
  { kind: "tag", name: "v1.10.0", commit: "f".repeat(40) },
  { kind: "tag", name: "1.2.3", commit: "e".repeat(40) },
];
const previewed = {
  rules: [],
  left: { branches: 0, tags: 0, examples: [] },
  clashes: [],
  refs: { items: REFS, cut: false },
};
const base = {
  "GET /images": listOf({ items: [entryOf()] }),
  "GET /image-destinations": {
    items: [registryOf(), registryOf({ id: "d2", name: "Office", address: "registry.example.com" })],
  },
  "GET /image-builders": { items: [] },
  "GET /settings/github": { configured: false, login: null, updatedAt: null, method: null, oauthApp: null },
};
const type = (name: string | RegExp, value: string, within_ = screen as ReturnType<typeof within>) =>
  fireEvent.change(within_.getByRole("textbox", { name }), { target: { value } });
async function choose(combobox: HTMLElement, option: string | RegExp) {
  fireEvent.keyDown(combobox, { key: "Enter" });
  fireEvent.keyDown(await screen.findByRole("option", { name: option }), { key: "Enter" });
}

describe("a new image", () => {
  const routes = {
    ...base,
    "GET /projects": { projects: [{ name: "shop", createdAt: "2026-01-01T00:00:00.000Z", services: [] }] },
  };

  it("points at what is missing, then is created and shown", async () => {
    const server = installFakeServer({
      ...routes,
      "POST /projects/shop/images": withStatus(201, settingsOf()),
      [`GET ${IMAGE}`]: entryOf({ lastBuild: null }),
      [`GET ${IMAGE}/builds`]: { items: [], next: null },
    });
    const app = renderApp("/images/new");

    fireEvent.click(await screen.findByRole("button", { name: "Create the image" }));
    expect(await screen.findByText("Use lowercase letters, digits and dashes.")).toBeTruthy();
    expect(screen.getByText("Use the form owner/repository.")).toBeTruthy();
    expect(screen.getByText("Choose a registry.")).toBeTruthy();
    expect(server.calls.filter(({ method }) => method !== "GET")).toEqual([]);

    type("Name", "app");
    type("Repository", "team/app");
    await choose(screen.getByRole("combobox", { name: "Registry" }), /Docker Hub/);
    type("Image", "team/app");
    // What is corrected is no longer reproached.
    expect(screen.queryByText("Choose a registry.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Create the image" }));

    await expectLocation(app, "/images/shop/app");
    expect(server.calls.filter(({ method }) => method !== "GET")).toEqual([
      {
        method: "POST",
        path: "/projects/shop/images",
        body: {
          name: "app",
          source: { type: "github", repository: "team/app" },
          dockerfile: "Dockerfile",
          context: "/",
          stage: "",
          platform: "linux/amd64",
          server: null,
          targets: [{ destination: "d1", repository: "team/app" }],
          reads: [],
          rules: [
            {
              on: "tag",
              pattern: "v{version}",
              tags: ["{version}"],
              dockerfile: null,
              context: null,
              stage: null,
            },
          ],
          watch: true,
        },
      },
    ]);
    expect(await screen.findByText("No build yet")).toBeTruthy();
  });

  it("shows what the rules would make of the repository, as they are typed", async () => {
    const server = installFakeServer({ ...routes, "POST /projects/shop/images/preview": previewed });
    renderApp("/images/new");
    await screen.findByRole("button", { name: "Create the image" });
    type("Repository", "team/app");
    fireEvent.click(screen.getByRole("button", { name: "Read the repository" }));

    const rules = within(await screen.findByRole("region", { name: "What to build" }));
    expect(await rules.findByText("It takes 2 Git tags, the last being:")).toBeTruthy();
    // The highest version first, whatever the letters say.
    expect(rules.getAllByText(/^v1\./).map((line) => line.textContent)).toEqual(["v1.10.0", "v1.2.3"]);
    expect(rules.getByText("No rule takes: 2 branches · 1 Git tag")).toBeTruthy();

    fireEvent.click(rules.getByRole("button", { name: "Rule for branches" }));
    const [, second] = rules.getAllByRole("textbox", { name: "Names of the image" });
    fireEvent.change(rules.getByRole("textbox", { name: "Branches" }), {
      target: { value: "updates/{short}-{rest}" },
    });
    fireEvent.change(second as HTMLElement, { target: { value: "updates-{short}" } });
    expect(rules.getByText("updates/2026-minor")).toBeTruthy();
    expect(rules.getByText("updates-2026")).toBeTruthy();

    // Two tags that would be the same version are told before anything is saved.
    fireEvent.click(rules.getByRole("button", { name: "Rule for Git tags" }));
    const patterns = rules.getAllByRole("textbox", { name: "Git tags" });
    fireEvent.change(patterns.at(-1) as HTMLElement, { target: { value: "{version}" } });
    expect(await rules.findByText(/Several Git tags would get the same version/)).toBeTruthy();
    expect(rules.getByText("1.2.3 ← v1.2.3, 1.2.3")).toBeTruthy();

    expect(server.calls.filter(({ method }) => method !== "GET")).toEqual([
      {
        method: "POST",
        path: "/projects/shop/images/preview",
        body: { source: { type: "github", repository: "team/app" }, rules: [] },
      },
    ]);
  });

  it("chooses the registry by itself when there is only one", async () => {
    installFakeServer({ ...routes, "GET /image-destinations": { items: [registryOf()] } });
    renderApp("/images/new");
    const registry = await screen.findByRole("combobox", { name: "Registry" });
    expect(registry.textContent).toBe("Docker Hub (docker.io)");
  });

  it("forgets what it read when the repository changes", async () => {
    installFakeServer({ ...routes, "POST /projects/shop/images/preview": previewed });
    renderApp("/images/new");
    await screen.findByRole("button", { name: "Create the image" });
    type("Repository", "team/app");
    fireEvent.click(screen.getByRole("button", { name: "Read the repository" }));
    expect(await screen.findByText("It takes 2 Git tags, the last being:")).toBeTruthy();
    type("Repository", "team/other");
    expect(screen.queryByText("It takes 2 Git tags, the last being:")).toBeNull();
  });
});

describe("the settings of an image", () => {
  const routes = {
    ...base,
    [`GET ${IMAGE}`]: entryOf(),
    [`GET ${IMAGE}/settings`]: settingsOf(),
  };
  const saved = (server: ReturnType<typeof installFakeServer>) =>
    server.calls.find(({ method }) => method === "PUT")?.body as UpdateImageRequest | undefined;

  it("keeps the arguments nobody asked to see out of what it sends", async () => {
    const server = installFakeServer({ ...routes, [`PUT ${IMAGE}`]: settingsOf() });
    renderApp("/images/shop/app/settings");

    expect(await screen.findByText("APP_ENV")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Rule for branches" }));
    fireEvent.click(screen.getByRole("button", { name: "Move rule 2 up" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(saved(server)).toBeDefined());
    expect(saved(server)).not.toHaveProperty("arguments");
    expect(saved(server)?.rules).toEqual([
      { on: "branch", pattern: "main", tags: ["main"], dockerfile: null, context: null, stage: null },
      {
        id: "r1",
        on: "tag",
        pattern: "v{version}",
        tags: ["{version}", "latest"],
        dockerfile: null,
        context: null,
        stage: null,
      },
    ]);
    expect(await screen.findByText("Image saved")).toBeTruthy();
  });

  it("shows the arguments to whoever asks, and sends them back changed", async () => {
    const server = installFakeServer({
      ...routes,
      [`POST ${IMAGE}/arguments/reveal`]: { arguments: "APP_ENV=production", rules: {} },
      [`PUT ${IMAGE}`]: settingsOf(),
    });
    renderApp("/images/shop/app/settings");
    fireEvent.click(await screen.findByRole("button", { name: "Show the values" }));
    const field = await screen.findByRole("textbox", { name: /^Arguments/ });
    expect((field as HTMLTextAreaElement).value).toBe("APP_ENV=production");
    fireEvent.change(field, { target: { value: "APP_ENV=staging" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saved(server)?.arguments).toBe("APP_ENV=staging"));
  });

  it("gives a rule another Dockerfile and another stage than the image's", async () => {
    const server = installFakeServer({ ...routes, [`PUT ${IMAGE}`]: settingsOf() });
    renderApp("/images/shop/app/settings");
    const rules = within(await screen.findByRole("region", { name: "What to build" }));
    fireEvent.click(rules.getByRole("button", { name: "Use another recipe" }));
    // A blank one shows what it falls back to.
    const dockerfile = rules.getByRole("textbox", { name: /^Dockerfile/ }) as HTMLInputElement;
    expect(dockerfile.placeholder).toBe("docker/Dockerfile");
    fireEvent.change(dockerfile, { target: { value: "docker/slim.Dockerfile" } });
    await choose(rules.getByRole("combobox", { name: "Stage" }), "Another");
    fireEvent.change(rules.getByRole("textbox", { name: "Name of the stage" }), {
      target: { value: "production" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(saved(server)?.rules?.[0]).toMatchObject({
        dockerfile: "docker/slim.Dockerfile",
        context: null,
        stage: "production",
      }),
    );
  });

  it("shows the secret of a signal once, with what GitHub said", async () => {
    const signal = {
      path: "/api/v1/images/hook/s1",
      managed: false,
      paused: false,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const server = installFakeServer({
      ...routes,
      [`POST ${IMAGE}/signal`]: { signal, secret: "one-time-secret", refusal: "Resource not accessible" },
    });
    renderApp("/images/shop/app/settings");
    fireEvent.click(await screen.findByRole("button", { name: "Make a signal" }));
    server.set({ [`GET ${IMAGE}/settings`]: settingsOf({ signal }) });
    expect(await screen.findByText("one-time-secret")).toBeTruthy();
    expect(screen.getByText("Resource not accessible")).toBeTruthy();
    expect(await screen.findByText("http://localhost:3000/api/v1/images/hook/s1")).toBeTruthy();
  });

  it("asks for another server when its own is gone, and chooses none by itself", async () => {
    const lost = settingsOf({ lostServer: "far" });
    const server = installFakeServer({
      ...routes,
      [`GET ${IMAGE}/settings`]: lost,
      [`PUT ${IMAGE}`]: lost,
      "GET /image-builders": { items: [builderOf()] },
    });
    renderApp("/images/shop/app/settings");
    expect(await screen.findByText(/^Its server is gone\. Nothing builds it until you choose/)).toBeTruthy();
    const choice = screen.getByRole("combobox", { name: "Server" });
    expect(choice.textContent).toBe("far, which is gone");

    // Something else saved, the image still waits for somebody to choose.
    type("Stage", "production");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saved(server)?.stage).toBe("production"));
    expect(saved(server)).not.toHaveProperty("server");

    server.calls.length = 0;
    await choose(screen.getByRole("combobox", { name: "Server" }), /^The usual one/);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saved(server)).toHaveProperty("server", null));
  });

  it("keeps a secret for the builds of Git tags, without asking for its value again", async () => {
    const secret = { name: "NPM_TOKEN", updatedAt: "2026-01-01T00:00:00.000Z", tagsOnly: false };
    const server = installFakeServer({
      ...routes,
      [`GET ${IMAGE}/settings`]: settingsOf({ secrets: [secret] }),
      [`PUT ${IMAGE}/secrets/NPM_TOKEN`]: settingsOf({ secrets: [{ ...secret, tagsOnly: true }] }),
      [`PUT ${IMAGE}/secrets/DEPLOY_KEY`]: settingsOf({ secrets: [secret] }),
    });
    renderApp("/images/shop/app/settings");
    expect(
      await screen.findByText(/whoever pushes a branch decides what its build does with it/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "Give NPM_TOKEN to the builds of Git tags only" }));
    await waitFor(() => expect(server.calls.filter(({ method }) => method === "PUT")).toHaveLength(1));

    const form = within(screen.getByRole("region", { name: "Secrets" }));
    type("Name", "DEPLOY_KEY", form);
    fireEvent.change(form.getByLabelText("Value"), { target: { value: "a-secret-nobody-reads" } });
    fireEvent.click(form.getByRole("checkbox", { name: "Git tags only" }));
    fireEvent.click(form.getByRole("button", { name: "Save the secret" }));
    await waitFor(() =>
      expect(server.calls.filter(({ method }) => method === "PUT").map(({ body }) => body)).toEqual([
        { tagsOnly: true },
        { value: "a-secret-nobody-reads", tagsOnly: true },
      ]),
    );
  });

  it("lets an operator read them and nothing more", async () => {
    const server = installFakeServer({ ...routes, ...AS_OPERATOR });
    renderApp("/images/shop/app/settings");
    expect(await screen.findByText("Administrators change these settings.")).toBeTruthy();
    const dockerfile = screen.getByRole("textbox", { name: "Dockerfile" }) as HTMLInputElement;
    expect(dockerfile.matches(":disabled")).toBe(true);
    for (const name of ["Save", "Save the secret", "Make a signal", "Delete the image"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    // What only an administrator may list is not even asked for.
    expect(server.calls.some(({ path }) => path.startsWith("/image-"))).toBe(false);
  });

  it("deletes the image once its name is typed", async () => {
    const server = installFakeServer({
      ...routes,
      [`DELETE ${IMAGE}`]: () => new Response(null, { status: 204 }),
    });
    const app = renderApp("/images/shop/app/settings");
    fireEvent.click(await screen.findByRole("button", { name: "Delete the image" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Delete app?" }));
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "app" } });
    fireEvent.click(dialog.getByRole("button", { name: "Delete the image" }));
    await expectLocation(app, "/images");
    expect(server.calls.find(({ method }) => method === "DELETE")).toEqual({
      method: "DELETE",
      path: IMAGE,
      body: { confirm: "app" },
    });
  });
});
