// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type {
  RegistryCleanup,
  RegistryCleanupList,
  RegistryCleanupRun,
  RegistryCleanupSettings,
  RegistryTagFamilies,
  RegistryUntaggedImage,
  ServiceDetail,
} from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeRoute,
  type FakeServer,
  installFakeServer,
  renderApp,
  resetApp,
  SIGNED_IN,
  withStatus,
} from "../../testing/appHarness";
import { draftOf, isSame, newRule, readDraft } from "./cleanup-values";

afterEach(resetApp);

const SERVICE = "/projects/shop/services/images";
const CLEANUP = `${SERVICE}/registry/cleanup`;
const PAGE = "/projects/shop/registry/images/cleanup";
const LONG_AGO = "2026-01-01T00:00:00.000Z";
const GB = 1024 ** 3;

const detail: ServiceDetail = {
  projectName: "shop",
  name: "images",
  type: "registry",
  status: "running",
  replicas: { running: 1, desired: 1 },
  activeAction: null,
  runtimeUncertain: null,
  wake: ["succeeded"],
  lastDeployedAt: LONG_AGO,
  createdAt: LONG_AGO,
  source: null,
  notes: "",
  notesHidden: false,
  stopped: false,
  primaryUrl: "https://registry.example.com/",
  pendingChanges: false,
  answering: null,
};

const REVIEWS: RegistryCleanupSettings = {
  rules: [{ images: "*", tags: "review-*", keep: { type: "days", days: 14 } }],
  production: [],
  downloadedDays: 90,
  untaggedDays: null,
};

const cleanup = (overrides: Partial<RegistryCleanup> = {}): RegistryCleanup => ({
  rules: [],
  production: [],
  downloadedDays: 90,
  untaggedDays: null,
  state: "off",
  accepted: null,
  nextAt: null,
  last: null,
  skippedDays: 0,
  ...overrides,
});

const running = (overrides: Partial<RegistryCleanup> = {}): RegistryCleanup =>
  cleanup({
    ...REVIEWS,
    state: "on",
    accepted: { at: LONG_AGO, by: "ada@example.com" },
    nextAt: "2026-06-16T03:00:00.000Z",
    ...overrides,
  });

const run = (what: Partial<RegistryCleanupRun>): RegistryCleanupRun => ({
  at: LONG_AGO,
  outcome: "nothing",
  versions: 0,
  untagged: 0,
  freedBytes: 0,
  silent: { count: 0, names: [] },
  ...what,
});

const version = (tag: string) => ({
  image: "team/site",
  tag,
  bytes: 2 * GB,
  pushedAt: LONG_AGO,
  downloadedAt: null,
  rule: 0,
});

const list = (overrides: Partial<RegistryCleanupList> = {}): RegistryCleanupList => ({
  status: "ready",
  id: "list-1",
  versions: 40,
  partial: false,
  leaving: [version("review-1"), version("review-2")],
  leavingTotal: 2,
  kept: [{ ...version("review-3"), keptFor: "used" }],
  keptTotal: 1,
  rules: [{ versions: 5, leaving: 2 }],
  untagged: { leaving: [], leavingTotal: 0, staying: 0, bytes: 0 },
  usedBytes: 30 * GB,
  leavingBytes: 4 * GB,
  freedBytes: GB,
  silent: { count: 0, names: [] },
  ...overrides,
});

const families: RegistryTagFamilies = {
  status: "ready",
  images: 4,
  versions: 40,
  families: [
    { pattern: "review-*", versions: 25, images: 4, bytes: 12 * GB, lastPushedAt: LONG_AGO },
    { pattern: "v*", versions: 15, images: 4, bytes: 9 * GB, lastPushedAt: LONG_AGO },
  ],
};

const base = (extra: FakeRoute = {}): FakeRoute => ({
  "GET /projects": { projects: [{ name: "shop", createdAt: LONG_AGO, services: [] }] },
  [`GET ${SERVICE}`]: detail,
  [`GET ${CLEANUP}`]: cleanup(),
  [`GET ${CLEANUP}/tags`]: families,
  [`POST ${CLEANUP}/preview`]: list(),
  ...extra,
});

const button = (name: string | RegExp) => screen.findByRole("button", { name });
const field = (name: string) => screen.findByRole("textbox", { name });
const type = async (name: string, value: string) =>
  fireEvent.change(await field(name), { target: { value } });
const sent = (server: FakeServer, method: string) =>
  server.calls.filter((call) => call.method === method && call.path.startsWith(CLEANUP));
const typed = async (name: string) => ((await field(name)) as HTMLInputElement).value;

describe("the clean-up of a registry", () => {
  it("has no rule to start with, and offers how its own tags start to write one", async () => {
    const server = installFakeServer(base());
    renderApp(PAGE);

    expect(await screen.findByText("No rule: every version stays")).toBeTruthy();
    expect((await button("See what would leave")).getAttribute("aria-disabled")).toBe("true");
    expect(await screen.findByText("25 versions, 12 GB")).toBeTruthy();

    fireEvent.click(await button("Add a rule for review-*"));
    expect([await typed("Tags of rule 1"), await typed("Images of rule 1")]).toEqual(["review-*", "*"]);
    expect(await typed("Days of rule 1")).toBe("30");
    // It is one already, and nothing was saved for it.
    expect(screen.queryByRole("button", { name: "Add a rule for review-*" })).toBeNull();
    expect(server.calls.every(({ method }) => method === "GET")).toBe(true);
  });

  it("shows what rules would take away, and what stays all the same, without saving them", async () => {
    const server = installFakeServer(base());
    renderApp(PAGE);

    fireEvent.click(await button("Add a rule for review-*"));
    await type("Days of rule 1", "14");
    await type("Tags of production", "v* production");
    fireEvent.click(await button("See what would leave"));

    expect(await screen.findByText("team/site:review-1")).toBeTruthy();
    expect(screen.getByText("of the 40 there are")).toBeTruthy();
    expect(screen.getByText("1.0 GB")).toBeTruthy();
    expect(screen.getByText(/of the 30 GB the registry uses/)).toBeTruthy();
    expect(screen.getByText(/Added up one by one, they are 4.0 GB/)).toBeTruthy();
    expect(screen.queryByText("team/site:review-3")).toBeNull();
    fireEvent.click(await button("Show which"));
    expect(screen.getByText("team/site:review-3")).toBeTruthy();
    expect(screen.getAllByText("A service uses it, or keeps it to go back to").length).toBeGreaterThan(0);

    expect(sent(server, "POST").map(({ body }) => body)).toEqual([
      { ...REVIEWS, production: ["v*", "production"] },
    ]);
    expect(sent(server, "PUT")).toEqual([]);
  });

  it("says how far it is while the registry is gone through", async () => {
    const server = installFakeServer(
      base({ [`POST ${CLEANUP}/preview`]: { status: "reading", read: 12, total: 92 } }),
    );
    renderApp(PAGE);
    fireEvent.click(await button("Add a rule for review-*"));
    fireEvent.click(await button("See what would leave"));

    expect(await screen.findByText(/12 of 92 images/)).toBeTruthy();
    server.set({ [`POST ${CLEANUP}/preview`]: list() });
    expect(await screen.findByText("team/site:review-1", undefined, { timeout: 5000 })).toBeTruthy();
  });

  it("deletes once somebody has typed the registry's name, after saving the rules they saw", async () => {
    const server = installFakeServer(
      base({
        [`PUT ${CLEANUP}`]: running({ state: "waiting", accepted: null }),
        [`POST ${CLEANUP}/acceptance`]: withStatus(202, { id: "a1", type: "registry.cleanup" }),
      }),
    );
    renderApp(PAGE);
    fireEvent.click(await button("Add a rule for review-*"));
    await type("Days of rule 1", "14");
    fireEvent.click(await button("See what would leave"));
    fireEvent.click(await button("Delete these 2 versions"));

    const dialog = within(await screen.findByRole("dialog", { name: "Delete these 2 versions?" }));
    expect(dialog.getByText(/deleted every night without asking again/)).toBeTruthy();
    const confirm = dialog.getByRole("button", { name: "Delete" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "images" } });
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(
        server.calls
          .filter(({ method, path }) => method !== "GET" && !path.endsWith("/preview"))
          .map(({ method, path, body }) => [method, path, body]),
      ).toEqual([
        ["PUT", CLEANUP, REVIEWS],
        ["POST", `${CLEANUP}/acceptance`, { list: "list-1" }],
      ]),
    );
  });

  it("makes a new list when the one agreed to no longer holds", async () => {
    const server = installFakeServer(
      base({
        [`GET ${CLEANUP}`]: running(),
        [`POST ${CLEANUP}/acceptance`]: withStatus(409, {
          error: { code: "registry_cleanup_outdated", message: "Changed." },
        }),
      }),
    );
    renderApp(PAGE);
    fireEvent.click(await button("See what would leave"));
    fireEvent.click(await button("Delete these 2 versions"));
    server.set({
      [`POST ${CLEANUP}/preview`]: list({ id: "list-2", leavingTotal: 1, leaving: [version("review-2")] }),
    });
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "images" } });
    fireEvent.click(dialog.getByRole("button", { name: "Delete" }));

    expect(await dialog.findByText(/Something has changed since this list was made/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("team/site:review-1")).toBeNull());
  });

  it("asks to look again once the rules on the page are others", async () => {
    installFakeServer(base({ [`GET ${CLEANUP}`]: running() }));
    renderApp(PAGE);
    fireEvent.click(await button("See what would leave"));
    expect(await button("Delete these 2 versions")).toBeTruthy();

    await type("Days of rule 1", "7");
    expect(await screen.findByText(/The rules have changed since this list/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Delete these 2 versions" })).toBeNull();
  });

  it("lets nobody agree while a server does not say what it uses", async () => {
    installFakeServer(
      base({
        [`GET ${CLEANUP}`]: running(),
        [`POST ${CLEANUP}/preview`]: list({ id: null, silent: { count: 1, names: ["north"] } }),
      }),
    );
    renderApp(PAGE);
    fireEvent.click(await button("See what would leave"));

    expect(await screen.findByText("Nothing can be deleted for now")).toBeTruthy();
    expect(screen.getByText(/^north doesn't say which images it uses/)).toBeTruthy();
    expect((await button("Delete these 2 versions")).getAttribute("aria-disabled")).toBe("true");
  });

  it("goes by rules that take nothing away today, without a word to type", async () => {
    const server = installFakeServer(
      base({
        [`GET ${CLEANUP}`]: running({ state: "waiting", accepted: null, nextAt: null }),
        [`POST ${CLEANUP}/preview`]: list({ leaving: [], leavingTotal: 0, kept: [], keptTotal: 0 }),
        [`POST ${CLEANUP}/acceptance`]: withStatus(202, { id: "a1", type: "registry.cleanup" }),
      }),
    );
    renderApp(PAGE);
    fireEvent.click(await button("See what would leave"));
    fireEvent.click(await button("Go by these rules every night"));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Agree" }));
    await waitFor(() => expect(sent(server, "POST").at(-1)?.body).toEqual({ list: "list-1" }));
    // They are saved as they are.
    expect(sent(server, "PUT")).toEqual([]);
  });

  it("has nothing more to agree to when its rules apply already and take nothing away today", async () => {
    installFakeServer(
      base({
        [`GET ${CLEANUP}`]: running(),
        [`POST ${CLEANUP}/preview`]: list({ leaving: [], leavingTotal: 0, kept: [], keptTotal: 0 }),
      }),
    );
    renderApp(PAGE);
    fireEvent.click(await button("See what would leave"));
    expect(await screen.findByText(/These rules already apply every night/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Go by these rules every night" })).toBeNull();
  });

  it("says which rule is wrong, and asks nothing of the registry", async () => {
    const server = installFakeServer(base());
    renderApp(PAGE);
    fireEvent.click(await button("Add a rule"));
    fireEvent.click(await button("Add a rule for v*"));
    await type("Days of rule 2", "0");
    fireEvent.click(await button("See what would leave"));

    expect(await screen.findByText(/Enter a whole tag, such as 1.2.0/)).toBeTruthy();
    expect(screen.getByText("Enter a number of days from 1 to 3650.")).toBeTruthy();
    expect((await field("Tags of rule 1")).getAttribute("aria-invalid")).toBe("true");
    expect(sent(server, "POST")).toEqual([]);
  });

  it("reads rules in the order they are moved to", async () => {
    const server = installFakeServer(base({ [`PUT ${CLEANUP}`]: cleanup() }));
    renderApp(PAGE);
    fireEvent.click(await button("Add a rule for review-*"));
    fireEvent.click(await button("Add a rule for v*"));
    fireEvent.click(await button("Move rule 2 up"));
    fireEvent.click(await button("Remove rule 2"));
    expect(await typed("Tags of rule 1")).toBe("v*");
    fireEvent.click(await button("Save without deleting"));
    await waitFor(() => expect(sent(server, "PUT")[0]?.body).toMatchObject({ rules: [{ tags: "v*" }] }));
  });

  it("says when it goes by its rules, who agreed, and what came of it", async () => {
    const last = run({ outcome: "cleaned", versions: 31, freedBytes: 5 * GB });
    const server = installFakeServer(
      base({ [`GET ${CLEANUP}`]: running({ last }), [`DELETE ${CLEANUP}/acceptance`]: cleanup(REVIEWS) }),
    );
    renderApp(PAGE);

    expect(await screen.findByText("Old versions leave every night")).toBeTruthy();
    expect(screen.getByText(/^Agreed to by ada@example.com/)).toBeTruthy();
    expect(screen.getByText(/31 versions deleted, 5.0 GB given back/)).toBeTruthy();

    fireEvent.click(await button("Stop the clean-up"));
    const dialog = within(await screen.findByRole("dialog", { name: "Stop the clean-up?" }));
    fireEvent.click(dialog.getByRole("button", { name: "Stop the clean-up" }));
    await waitFor(() => expect(sent(server, "DELETE")).toHaveLength(1));
  });

  it("says that it stopped by itself, and why", async () => {
    const last = run({ outcome: "stopped", versions: 812 });
    installFakeServer(base({ [`GET ${CLEANUP}`]: running({ state: "stopped", nextAt: null, last }) }));
    renderApp(PAGE);
    expect(await screen.findByText(/^The clean-up stopped by itself/)).toBeTruthy();
    expect(screen.getByText(/taken 812 versions away in one night/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop the clean-up" })).toBeNull();
  });

  it("says that nights were skipped, and which server did not answer", async () => {
    const last = run({ outcome: "skipped", silent: { count: 1, names: ["north"] } });
    installFakeServer(base({ [`GET ${CLEANUP}`]: running({ skippedDays: 4, last }) }));
    renderApp(PAGE);
    expect(await screen.findByText("Not cleaned up for 4 days")).toBeTruthy();
    expect(screen.getByText(/north didn't say what it uses/)).toBeTruthy();
  });

  it("is read by everybody in the project, and changed by its maintainers", async () => {
    installFakeServer(
      base({
        [`GET ${CLEANUP}`]: running({ production: ["v*"] }),
        "GET /auth/session": { ...SIGNED_IN, user: { ...SIGNED_IN.user, role: "member", hostAdmin: false } },
        "GET /auth/identity": {
          user: { id: "u1", email: "member@example.com", role: "member" },
          credential: { kind: "session" },
          projects: [{ name: "shop", role: "operator" }],
          allProjects: null,
          operations: [],
        },
      }),
    );
    renderApp(PAGE);
    expect(await screen.findByText(/stays 14 days/)).toBeTruthy();
    expect(screen.getByText(/The last version of each image under v\* always stays/)).toBeTruthy();
    expect(screen.getByText(/a maintainer of this project writes the rules/)).toBeTruthy();
    expect(screen.getByText("An image that no longer has a tag stays for good.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop the clean-up" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add a rule" })).toBeNull();
  });
});

describe("images without a tag", () => {
  const untagged: RegistryUntaggedImage = {
    image: "team/site",
    digest: `sha256:${"ab".repeat(32)}`,
    bytes: GB,
    since: LONG_AGO,
    sentAt: LONG_AGO,
  };
  const only = (what: RegistryCleanupList["untagged"]): RegistryCleanupList =>
    list({ leaving: [], leavingTotal: 0, kept: [], keptTotal: 0, untagged: what });

  it("leave once somebody gave them a number of days and agreed to the list", async () => {
    const server = installFakeServer(
      base({
        [`POST ${CLEANUP}/preview`]: only({
          leaving: [untagged],
          leavingTotal: 1,
          staying: 3,
          bytes: 5 * GB,
        }),
        [`PUT ${CLEANUP}`]: cleanup(),
        [`POST ${CLEANUP}/acceptance`]: withStatus(202, { id: "a1", type: "registry.cleanup" }),
      }),
    );
    renderApp(PAGE);
    expect((await button("See what would leave")).getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(await screen.findByRole("combobox", { name: "What becomes of images without a tag" }));
    fireEvent.click(await screen.findByRole("option", { name: "For" }));
    await type("Days that images without a tag stay", "soon");
    fireEvent.click(await button("See what would leave"));
    expect(await screen.findByText("Enter a number of days from 0 to 3650.")).toBeTruthy();
    expect(sent(server, "POST")).toEqual([]);

    await type("Days that images without a tag stay", "7");
    fireEvent.click(await button("See what would leave"));
    expect(await screen.findByText("team/site@sha256:abababababab…")).toBeTruthy();
    // On a phone, where two dates side by side would say nothing.
    expect(screen.getByText(/^Sent .+, first seen without a tag .+$/)).toBeTruthy();
    expect(screen.getByText("of the 4 there are, which take 5.0 GB")).toBeTruthy();
    expect(screen.getByText(/^Those that stay have not been without a tag for long enough/)).toBeTruthy();

    fireEvent.click(await button("Delete this image"));
    const dialog = within(await screen.findByRole("dialog", { name: "Delete this image?" }));
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "images" } });
    fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(sent(server, "PUT")[0]?.body).toEqual({
        rules: [],
        production: [],
        downloadedDays: 90,
        untaggedDays: 7,
      }),
    );
  });

  it("are counted while they stay for good, for somebody to know of them", async () => {
    installFakeServer(
      base({
        [`GET ${CLEANUP}`]: running(),
        [`POST ${CLEANUP}/preview`]: only({ leaving: [], leavingTotal: 0, staying: 14, bytes: 5 * GB }),
      }),
    );
    renderApp(PAGE);
    fireEvent.click(await button("See what would leave"));
    expect(await screen.findByText("of the 14 there are, which take 5.0 GB")).toBeTruthy();
    expect(screen.getByText(/^Images without a tag stay for good, unless you choose/)).toBeTruthy();
  });

  it("are told from the versions in what came of a night, and in what stopped one", async () => {
    const last = run({ outcome: "cleaned", versions: 2, untagged: 3, freedBytes: 5 * GB });
    installFakeServer(base({ [`GET ${CLEANUP}`]: running({ last, untaggedDays: 7 }) }));
    renderApp(PAGE);
    expect(
      await screen.findByText(/5 images deleted, 3 of them without a tag, 5.0 GB given back/),
    ).toBeTruthy();
    resetApp();

    const stopped = run({ outcome: "stopped", versions: 2, untagged: 812 });
    installFakeServer(
      base({ [`GET ${CLEANUP}`]: running({ state: "stopped", nextAt: null, last: stopped }) }),
    );
    renderApp(PAGE);
    expect(
      await screen.findByText(/deleted 814 images in one night, 812 of them without a tag/),
    ).toBeTruthy();
  });
});

describe("rules as they are typed", () => {
  it("come back as they were saved", () => {
    const settings: RegistryCleanupSettings = {
      rules: [
        { images: "team/*", tags: "review-*", keep: { type: "latest", count: 5 } },
        { images: "*", tags: "latest", keep: { type: "always" } },
      ],
      production: ["v*", "production"],
      downloadedDays: 0,
      untaggedDays: 0,
    };
    const read = readDraft(draftOf(settings));
    expect(read).toEqual({ settings });
    expect("settings" in read && isSame(read.settings, settings)).toBe(true);
    expect(isSame(settings, { ...settings, rules: [...settings.rules].reverse() })).toBe(false);
    expect(isSame(settings, { ...settings, untaggedDays: null })).toBe(false);
  });

  it("are told what is wrong with, one thing a rule", () => {
    const rules = [newRule("a*b"), { ...newRule("v*"), images: "Team" }, { ...newRule("v*"), amount: "1.5" }];
    const [tags, images, amount] = rules.map(({ key }) => key);
    const read = readDraft({
      rules,
      production: "a*b",
      downloadedDays: "-1",
      untagged: "days",
      untaggedDays: "soon",
    });
    expect(read).toEqual({
      problems: {
        rules: new Map([
          [tags, "tags"],
          [images, "images"],
          [amount, "days"],
        ]),
        production: "wrong",
        downloadedDays: true,
        untaggedDays: true,
      },
    });
  });
});
