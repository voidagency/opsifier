// @vitest-environment jsdom
import "../../testing/browser-stubs";
import {
  actionsTopic,
  type OutsideHandover,
  type OutsideHandoverTable,
  saveOutsideHandoverRequest,
} from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../../i18n";
import * as downloads from "../../lib/download";
import {
  expectLocation,
  type FakeRoute,
  installFakeServer,
  renderApp,
  resetApp,
  withStatus,
} from "../../testing/appHarness";
import {
  action,
  answers,
  dialog,
  EARLIER,
  expectNoViolation,
  LAST,
  press,
  problemOf,
  refusal,
  site,
  type,
} from "../outside-sites/testing";

afterEach(async () => {
  resetApp();
  vi.restoreAllMocks();
  await i18n.changeLanguage("en");
});

const SITE = "/settings/outside-sites/s1";
const API = "/outside-sites/s1/handovers";

const handover = (more: Partial<OutsideHandover> = {}): OutsideHandover => ({
  id: "h1",
  version: "1.4.0",
  brings: "A banner that asks before any cookie.",
  reference: "Ticket 12",
  steps: [
    { text: "Load the image.", commands: "docker load < shop.tar" },
    { text: "Start it again.", commands: null },
  ],
  checks: [{ gesture: "Open the site", expected: "The banner" }],
  back: "Start the image before it.",
  proofs: [{ text: "Tried on a copy", url: "https://reports.example/12" }],
  signs: [{ kind: "page", path: "/", status: 200, contains: ["Manage cookies"], lacks: [] }],
  handedAt: null,
  handedBy: null,
  seen: null,
  installedAt: null,
  late: false,
  changedBy: "admin@example.com",
  changedAt: EARLIER,
  ...more,
});
const given = handover({ handedAt: EARLIER, handedBy: "admin@example.com" });
const missing = handover({
  ...given,
  late: true,
  seen: {
    at: LAST,
    standing: "missing",
    running: null,
    findings: [
      { ...answers, state: "broken", seen: "text_missing", params: { path: "/", text: "Manage cookies" } },
    ],
  },
});

const onSite = (handovers: OutsideHandover[], more: FakeRoute = {}): FakeRoute => ({
  "GET /outside-sites/s1": site(),
  "GET /outside-sites/s1/deliveries": { program: null, deliveries: [] },
  "GET /outside-sites/s1/log-counts": { program: null, counts: [] },
  [`GET ${API}`]: { handovers },
  ...more,
});
const table = (more: Partial<OutsideHandoverTable> = {}): OutsideHandoverTable => ({
  settings: { day: null, days: 30 },
  nextAt: null,
  looking: null,
  handovers: [],
  ...more,
});
const sent = (server: ReturnType<typeof installFakeServer>) =>
  server.calls.filter(({ method }) => method !== "GET");
const section = async () => within(await screen.findByRole("region", { name: "Versions handed over" }));

describe("the versions a site was handed, on its page", () => {
  it("offers to prepare one, and has nothing to look for until one is given", async () => {
    installFakeServer(onSite([handover()]));
    renderApp(SITE);
    const region = await section();
    expect(region.getByText("1.4.0 was not handed over yet.")).toBeTruthy();
    expect(region.getByText("Being written · Ticket 12")).toBeTruthy();
    expect(region.queryByRole("button", { name: "Look now" })).toBeNull();
    const links = region.getAllByRole("link").map((link) => link.getAttribute("href"));
    expect(links).toEqual([`${SITE}/handovers/new`, `${SITE}/handovers/h1`]);
  });

  it("says which are not online, and looks again when asked", async () => {
    const look = action({ id: "a7", type: "outside.handovers" });
    const server = installFakeServer(onSite([missing], { "POST /outside-handovers/look": look }));
    const app = renderApp(SITE);
    const region = await section();
    expect(region.getByText("It is late.").parentElement?.textContent).toBe(
      "1.4.0 is not online. It is late.",
    );
    press("Look now", region);
    await waitFor(() => expect(sent(server)).toMatchObject([{ body: { site: "s1" } }]));
    const seen = { at: LAST, standing: "installed" as const, running: null, findings: [answers] };
    server.set(onSite([handover({ ...given, seen, installedAt: LAST })]));
    app.emit(actionsTopic, { ...look, status: "succeeded" });
    expect(await region.findByText("1.4.0 is online.")).toBeTruthy();
    expect(screen.getByText("The sites were looked at")).toBeTruthy();
  });
});

describe("one of them", () => {
  it("is shown as they get it, and is theirs to keep in their language", async () => {
    installFakeServer(onSite([handover()]));
    const download = vi.spyOn(downloads, "downloadText").mockImplementation(() => {});
    renderApp(`${SITE}/handovers/h1`);
    const article = within(await screen.findByRole("article", { name: "Shop: installing 1.4.0" }));
    expect(article.getByText("docker load < shop.tar")).toBeTruthy();
    expect(article.getByRole("link", { name: "Tried on a copy" }).getAttribute("href")).toBe(
      "https://reports.example/12",
    );
    press("Français");
    expect(screen.getByRole("article", { name: "Shop : installer 1.4.0" }).getAttribute("lang")).toBe("fr");
    press("Page");
    press("Text");
    expect(download.mock.calls.map(([name, , kind]) => [name, kind])).toEqual([
      ["shop-1-4-0.html", "text/html"],
      ["shop-1-4-0.md", "text/markdown"],
    ]);
    expect(download.mock.calls[1]?.[1]).toContain("## Retour arrière");
    await expectNoViolation();
  });

  it("is said to be given by a person, on the day it was", async () => {
    vi.useFakeTimers({ now: new Date("2026-05-04T15:00:00"), toFake: ["Date"] });
    const server = installFakeServer(
      onSite([handover({ signs: [] })], {
        [`POST ${API}/h1/handed`]: () => {
          server.set(onSite([given]));
          return given;
        },
      }),
    );
    renderApp(`${SITE}/handovers/h1`);
    expect(
      await screen.findByText(/^Nothing says what tells this version from the one before\./),
    ).toBeTruthy();
    press("It was handed over");
    const asked = await dialog();
    expect(asked.getByText(/so the panel won't be able to tell/)).toBeTruthy();
    type("Day", "2026-05-05");
    press("It was handed over", asked);
    await waitFor(() => expect(problemOf("Day")).toBe("This day is still to come."));
    type("Day", "2026-05-02");
    press("It was handed over", asked);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent(server)).toMatchObject([{ body: { at: new Date("2026-05-02T12:00:00").toISOString() } }]);
    expect(await screen.findByRole("link", { name: "Change what tells it" })).toBeTruthy();
    vi.useRealTimers();
  });

  it("says why it is not online, and goes away when it is of no use", async () => {
    const server = installFakeServer(onSite([missing], { [`DELETE ${API}/h1`]: {} }));
    const app = renderApp(`${SITE}/handovers/h1`);
    const why = within(await screen.findByRole("region", { name: "What the site showed" }));
    expect(why.getByRole("img", { name: "Not as expected" })).toBeTruthy();
    press("Remove");
    press("Remove", await dialog());
    await expectLocation(app, SITE);
    expect(sent(server).map(({ method, path }) => `${method} ${path}`)).toEqual([`DELETE ${API}/h1`]);
  });

  it("is a page of its own even when it was removed meanwhile", async () => {
    installFakeServer(onSite([]));
    renderApp(`${SITE}/handovers/h1`);
    expect(await screen.findByText("This version is no longer written here")).toBeTruthy();
  });
});

describe("writing one", () => {
  it("says what is missing, each where it is, and sends what was written", async () => {
    const server = installFakeServer(
      onSite([], {
        [`POST ${API}`]: (body: unknown) => {
          saveOutsideHandoverRequest.parse(body);
          server.set(onSite([handover()]));
          return handover();
        },
      }),
    );
    const app = renderApp(`${SITE}/handovers/new`);
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => expect(problemOf("Version")).toBe("This is needed."));
    expect(problemOf("Going back")).toBe("This is needed.");
    expect(screen.getByText("Say how to install it: one step at least.")).toBeTruthy();
    expect(screen.getByText("Say what to look at afterwards: one check at least.")).toBeTruthy();
    await expectNoViolation();

    type("Version", "1.4.0");
    type("What it brings", "A banner.");
    type("What to do, step 1", "Load the image.");
    type("What to type, if anything, step 1", "export PASSWORD=correct-horse-battery");
    type("Do this, check 1", "Open the site");
    type("What should be seen, check 1", "The banner");
    type("Going back", "Start the image before it.");
    press("Add a page");
    type("Address, page 1", "cookies");
    type("Texts that should be there, page 1", "Manage cookies");
    press("Save");
    await waitFor(() =>
      expect(problemOf("What to type, if anything, step 1")).toContain("looks like a password or a key"),
    );
    expect(problemOf("Address, page 1")).toContain("It starts with /.");
    expect(sent(server)).toEqual([]);

    type("What to type, if anything, step 1", "docker load < shop.tar");
    type("Address, page 1", "/cookies");
    press("Save");
    await expectLocation(app, `${SITE}/handovers/h1`);
    expect(sent(server)[0]?.body).toEqual({
      version: "1.4.0",
      reference: null,
      brings: "A banner.",
      steps: [{ text: "Load the image.", commands: "docker load < shop.tar" }],
      checks: [{ gesture: "Open the site", expected: "The banner" }],
      back: "Start the image before it.",
      proofs: [],
      signs: [{ kind: "page", path: "/cookies", status: 200, contains: ["Manage cookies"], lacks: [] }],
    });
  });

  it("starts from the one given last, whose way in and way back are most often the same", async () => {
    const taken = withStatus(
      400,
      refusal("validation_failed", "Some fields need attention.", {
        version: "This version was written down already",
      }),
    );
    const server = installFakeServer(onSite([given], { [`POST ${API}`]: taken }));
    renderApp(`${SITE}/handovers/new`);
    expect(
      await screen.findByText(/^The steps, the checks and the way back are those of 1\.4\.0/),
    ).toBeTruthy();
    const textOf = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value;
    expect([textOf("Version"), textOf("What it brings"), textOf("What to do, step 2")]).toEqual([
      "",
      "",
      "Start it again.",
    ]);
    expect(screen.queryByLabelText("Address, page 1")).toBeNull();
    type("Version", "1.4.0");
    type("What it brings", "Another thing.");
    press("Save");
    await waitFor(() => expect(problemOf("Version")).toBe("This version is written here already."));
    expect(sent(server)).toHaveLength(1);
  });

  it("only changes what tells it once it was given", async () => {
    const server = installFakeServer(onSite([given], { [`PUT ${API}/h1`]: given }));
    const app = renderApp(`${SITE}/handovers/h1/edit`);
    expect(await screen.findByText(/^This version was handed over, so the document stays/)).toBeTruthy();
    expect(screen.queryByLabelText("Version")).toBeNull();
    type("Texts that should be there, page 1", "Choose your cookies");
    press("Save");
    await expectLocation(app, `${SITE}/handovers/h1`);
    const { version, brings, steps, signs } = (sent(server)[0] as { body: unknown }).body as OutsideHandover;
    expect({ version, brings, steps }).toEqual({
      version: given.version,
      brings: given.brings,
      steps: given.steps,
    });
    expect(signs).toMatchObject([{ contains: ["Choose your cookies"] }]);
  });
});

describe("what every site was handed", () => {
  const PAGE = "/settings/outside-sites/handovers";
  const shop = { id: "s1", name: "Shop", host: "www.shop.example" };
  const cart = { id: "s2", name: "Cart", host: "cart.example" };

  it("has nothing to show at first, and says where to begin", async () => {
    installFakeServer({ "GET /outside-handovers": table() });
    renderApp(PAGE);
    expect(await screen.findByText("Nothing was handed over yet")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Look at all of them now" })).toBeNull();
  });

  it("shows those that are late alone, and gives the same as a table to keep", async () => {
    const download = vi.spyOn(downloads, "downloadCsv").mockImplementation(() => {});
    const handovers = [
      { ...missing, site: shop },
      { ...given, id: "h2", version: "3.0", site: cart },
    ];
    installFakeServer({ "GET /outside-handovers": table({ handovers }) });
    renderApp(PAGE);
    expect(await screen.findByRole("link", { name: "Cart" })).toBeTruthy();
    press("1 late");
    expect(screen.queryByRole("link", { name: "Cart" })).toBeNull();
    expect(screen.getByRole("link", { name: "1.4.0" }).getAttribute("href")).toBe(`${SITE}/handovers/h1`);
    press("Download the table");
    expect(download.mock.calls[0]?.[0]).toBe("versions-handed-over.csv");
    expect(download.mock.calls[0]?.[1].split("\r\n")).toHaveLength(3);
    await expectNoViolation();
  });

  it("is looked at once a month when somebody says which day", async () => {
    const server = installFakeServer({
      "GET /outside-handovers": table(),
      "PUT /outside-handovers/settings": (body: unknown) => {
        const settled = table({ settings: body as OutsideHandoverTable["settings"], nextAt: LAST });
        server.set({ "GET /outside-handovers": settled });
        return settled;
      },
    });
    renderApp(PAGE);
    expect(await screen.findByText("They are only looked at on demand.")).toBeTruthy();
    type("Day of the month", "31");
    press("Save");
    await waitFor(() =>
      expect(problemOf("Day of the month")).toBe("Enter a day from 1 to 28, or leave it blank."),
    );
    type("Day of the month", "5");
    press("Save");
    expect(await screen.findByText(/^Next look: /)).toBeTruthy();
    expect(sent(server)).toMatchObject([{ body: { day: 5, days: 30 } }]);
  });
});
