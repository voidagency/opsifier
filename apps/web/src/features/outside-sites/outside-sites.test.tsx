// @vitest-environment jsdom
import "../../testing/browser-stubs";
import {
  actionsTopic,
  defaultNotificationEvents,
  type OutsideReading,
  saveOutsideSiteRequest,
} from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { i18n } from "../../i18n";
import { formatDateTime } from "../../lib/format";
import {
  expectLocation,
  type FakeRoute,
  installFakeServer,
  renderApp,
  resetApp,
  SIGNED_IN,
  withStatus,
} from "../../testing/appHarness";
import {
  action,
  answers,
  closed,
  dialog,
  EARLIER,
  expectNoViolation,
  type Finding,
  isOff,
  LAST,
  last,
  open,
  press,
  problemOf,
  refusal,
  site,
  type,
} from "./testing";

afterEach(async () => {
  resetApp();
  await i18n.changeLanguage("en");
});

// Toasts outlive a test: each one that is looked for is about a site that no other test tells of.
const LIST = "/settings/outside-sites";
const PAGE = `${LIST}/s1`;
const NEW = `${LIST}/new`;

const silent: Finding = {
  key: "dns TXT shop.example present",
  kind: "dns",
  state: "unmeasured",
  seen: "dns_silent",
  params: { type: "TXT", name: "shop.example" },
  since: LAST,
  changed: false,
};
const reading = (more: Partial<OutsideReading> = {}): OutsideReading => ({
  id: 1,
  at: LAST,
  until: LAST,
  times: 1,
  trigger: "asked",
  askedBy: "admin@example.com",
  verdict: "held",
  findings: [closed],
  ...more,
});
const readings = (...all: OutsideReading[]) => ({ readings: all, next: null });

const when = (at: string) => formatDateTime(at, i18n.language);
/** What the page of a site asks for besides the site and what was found of it. */
const VERSIONS: FakeRoute = {
  "GET /outside-sites/s1/deliveries": { program: null, deliveries: [] },
  "GET /outside-sites/s1/log-counts": { program: null, counts: [] },
};
const PROJECTS: FakeRoute = {
  "GET /projects": {
    projects: ["blog", "shop"].map((name) => ({ name, createdAt: EARLIER, expiry: null, services: [] })),
    viewer: { admin: true, canCreate: true },
  },
};

const pick = async (label: string, option: string) => {
  fireEvent.click(screen.getByRole("combobox", { name: label }));
  fireEvent.click(await screen.findByRole("option", { name: option }));
};
const rowOf = async (name: string) =>
  within((await screen.findByRole("link", { name })).closest("tr") as HTMLElement);

describe("the sites that run elsewhere", () => {
  it("says what it is for while there is none, and how to add one", async () => {
    installFakeServer({ "GET /outside-sites": { sites: [] } });
    renderApp(LIST);
    expect(await screen.findByRole("heading", { name: "No site elsewhere yet" })).toBeTruthy();
    expect(screen.getByText(/Only add a site whose owner agrees\./)).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getAllByRole("link", { name: "Add a site" })).toHaveLength(1);
    expect(screen.getByRole("link", { name: "Add a site" }).getAttribute("href")).toBe(`${LIST}/new`);
  });

  it("says nothing of them while they load", async () => {
    let answer: (list: unknown) => void = () => {};
    installFakeServer({ "GET /outside-sites": () => new Promise((resolve) => (answer = resolve)) });
    renderApp(LIST);
    await screen.findByRole("heading", { name: "Sites elsewhere" });
    expect(screen.queryByRole("heading", { name: "No site elsewhere yet" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Add a site" })).toBeNull();
    answer({ sites: [site()] });
    expect(await screen.findByRole("link", { name: "Shop" })).toBeTruthy();
  });

  it("says why they can't be shown, and tries again", async () => {
    const server = installFakeServer({
      "GET /outside-sites": withStatus(403, refusal("forbidden", "Only an administrator can do this.")),
    });
    renderApp(LIST);
    const again = await screen.findByRole("button", { name: "Try again" });
    expect(screen.getByRole("alert").textContent).not.toBe("");
    server.set({ "GET /outside-sites": { sites: [site()] } });
    fireEvent.click(again);
    expect(await screen.findByRole("link", { name: "Shop" })).toBeTruthy();
  });

  it("shows how each one stands, problems first", async () => {
    const soon = new Date(Date.now() + 3 * 3_600_000).toISOString();
    installFakeServer({
      "GET /outside-sites": {
        sites: [
          site({ id: "s1", name: "Archive" }),
          site({ id: "s2", name: "Blog", last: last({ held: 12 }), nextAt: soon, schedule: "0 * * * *" }),
          site({
            id: "s3",
            name: "Cart",
            last: last({ verdict: "unmeasured", held: 0, unmeasured: 4 }),
            nextAt: LAST,
            schedule: "0 * * * *",
          }),
          site({
            id: "s4",
            name: "Shop",
            last: last({ verdict: "broken", held: 12, broken: 1 }),
            project: "shop",
            reference: "Ticket 12",
          }),
          site({ id: "s5", name: "Stock", last: last(), reading: { actionId: null } }),
          site({ id: "s6", name: "Tools", last: last(), atWork: "a9" }),
        ],
      },
    });
    renderApp(LIST);

    const table = within(await screen.findByRole("table"));
    const names = table
      .getAllByRole("link")
      .filter((link) => /^\/settings\/outside-sites\/s\d$/.test(link.getAttribute("href") ?? ""))
      .map(({ textContent }) => textContent);
    expect(names).toEqual(["Shop", "Cart", "Blog", "Stock", "Tools", "Archive"]);

    const shop = await rowOf("Shop");
    expect(shop.getByRole("img", { name: "Not as expected" })).toBeTruthy();
    expect(shop.getByText("www.shop.example")).toBeTruthy();
    expect(shop.getByText("12 as expected, 1 not, 0 not measured")).toBeTruthy();
    expect(shop.getByTitle(when(LAST))).toBeTruthy();
    expect(shop.getByText("On demand")).toBeTruthy();
    expect(shop.getByRole("link", { name: "shop" }).getAttribute("href")).toBe("/projects/shop");
    expect(shop.getByText("Ticket 12")).toBeTruthy();

    const cart = await rowOf("Cart");
    expect(cart.getByRole("img", { name: "Not measurable" })).toBeTruthy();
    expect(cart.getByText("0 as expected, 0 not, 4 not measured")).toBeTruthy();
    // Its time has come, and it waits for its turn.
    expect(cart.getByText("Any moment now")).toBeTruthy();

    const blog = await rowOf("Blog");
    expect(blog.getByRole("img", { name: "As expected" })).toBeTruthy();
    expect(blog.getByTitle(when(soon)).textContent).toBe("in 3 hours");

    const stock = await rowOf("Stock");
    expect(stock.getByRole("img", { name: "Being read" })).toBeTruthy();
    expect(isOff(stock.getByRole("button", { name: "Read Stock now" }))).toBe(true);
    expect(stock.getByRole("link", { name: "Change Stock" })).toBeTruthy();

    // Whatever its program is asked for, nobody reads a site nor changes it until that is over.
    const tools = await rowOf("Tools");
    expect(tools.getByRole("img", { name: "Program at work" })).toBeTruthy();
    expect(tools.queryByRole("link", { name: "Change Tools" })).toBeNull();
    for (const name of ["Read Tools now", "Change Tools", "Remove Tools"]) {
      expect(isOff(tools.getByRole("button", { name })), name).toBe(true);
    }
    fireEvent.focus(tools.getByRole("button", { name: "Change Tools" }));
    expect((await screen.findByRole("tooltip")).textContent).toContain(
      "The program on its server is at work.",
    );
    // Those that are being read count with it.
    expect(screen.getByRole("button", { name: "2 Under way" })).toBeTruthy();

    const archive = await rowOf("Archive");
    expect(archive.getByRole("img", { name: "Never read" })).toBeTruthy();
    expect(archive.getByRole("link", { name: "Change Archive" }).getAttribute("href")).toBe(
      `${LIST}/s1/edit`,
    );

    press("1 Not as expected");
    await waitFor(() => expect(screen.queryByRole("link", { name: "Blog" })).toBeNull());
    expect(screen.getByRole("link", { name: "Shop" })).toBeTruthy();
  });

  it("reads one that is asked for, and says when that is over", async () => {
    const server = installFakeServer({
      "GET /outside-sites": { sites: [site({ name: "Blog" })] },
      "POST /outside-sites/s1/readings": () => {
        server.set({
          "GET /outside-sites": { sites: [site({ name: "Blog", reading: { actionId: "a1" } })] },
        });
        return withStatus(202, action());
      },
    });
    const app = renderApp(LIST);
    const row = await rowOf("Blog");
    press("Read Blog now", row);
    expect(await row.findByRole("img", { name: "Being read" })).toBeTruthy();
    await waitFor(() => expect(isOff(row.getByRole("button", { name: "Read Blog now" }))).toBe(true));

    server.set({ "GET /outside-sites": { sites: [site({ name: "Blog", last: last() })] } });
    app.emit(actionsTopic, action({ status: "succeeded", finishedAt: LAST }));
    expect(await screen.findByText("Blog was read")).toBeTruthy();
    expect(await row.findByRole("img", { name: "As expected" })).toBeTruthy();
    expect(isOff(row.getByRole("button", { name: "Read Blog now" }))).toBe(false);
  });

  it("removes one once that is confirmed, and says that the site stays as it is", async () => {
    let answer: unknown = withStatus(409, refusal("outside_site_busy", "Blog is being read."));
    const server = installFakeServer({
      "GET /outside-sites": { sites: [site({ name: "Blog" })] },
      "DELETE /outside-sites/s1": () => answer,
    });
    renderApp(LIST);
    press("Remove Blog", await rowOf("Blog"));
    const asked = await dialog();
    expect(asked.getByRole("heading", { name: "Remove Blog?" })).toBeTruthy();
    expect(
      asked.getByText(/all that was found of it goes too\. The site itself is not touched\./),
    ).toBeTruthy();
    expect(asked.getByText(/its key is worth nothing any more\. Take it away from that server/)).toBeTruthy();
    expect(server.calls.some(({ method }) => method === "DELETE")).toBe(false);

    press("Remove", asked);
    expect(
      await asked.findByText(/This site is being read, or the program on its server is at work/),
    ).toBeTruthy();

    answer = new Response(null, { status: 204 });
    server.set({ "GET /outside-sites": { sites: [] } });
    press("Remove", asked);
    expect(await screen.findByText("Blog was removed")).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "No site elsewhere yet" })).toBeTruthy();
    expect(server.calls.filter(({ method }) => method === "DELETE").map(({ path }) => path)).toEqual([
      "/outside-sites/s1",
      "/outside-sites/s1",
    ]);
  });

  it("is in the settings of an administrator, and of nobody else", async () => {
    installFakeServer({ "GET /outside-sites": { sites: [site()] } });
    renderApp(LIST);
    const menu = within(await screen.findByRole("navigation", { name: "Settings" }));
    expect(menu.getByRole("link", { name: "Sites elsewhere" }).getAttribute("href")).toBe(LIST);
    resetApp();

    installFakeServer({
      "GET /auth/session": { ...SIGNED_IN, user: { ...SIGNED_IN.user, role: "member", hostAdmin: false } },
    });
    renderApp("/settings/about");
    const other = within(await screen.findByRole("navigation", { name: "Settings" }));
    expect(other.getByRole("link", { name: "About" })).toBeTruthy();
    expect(other.queryByRole("link", { name: "Sites elsewhere" })).toBeNull();
  });
});

describe("the page of a site", () => {
  const broken = site({
    last: last({ verdict: "broken", held: 1, broken: 1, unmeasured: 1 }),
    project: "shop",
    reference: "Ticket 12",
    schedule: "0 */6 * * *",
    nextAt: "2026-05-04T12:00:00.000Z",
  });
  const now = reading({ id: 3, verdict: "broken", findings: [answers, silent, open] });

  it("starts with what is not as expected, then what nobody can tell", async () => {
    installFakeServer({
      ...VERSIONS,
      "GET /outside-sites/s1": broken,
      "GET /outside-sites/s1/readings": readings(now),
    });
    renderApp(PAGE);

    await screen.findByRole("region", { name: "History" });
    const main = within(screen.getByRole("main"));
    expect(main.getAllByRole("heading", { level: 3 }).map(({ textContent }) => textContent)).toEqual([
      "Not as expected1",
      "Not measurable1",
      "As expected1",
      "History",
    ]);
    const found = (name: string) => within(main.getByRole("region", { name }));
    expect(found("Not as expected").getByText("/admin is open: it answers 200.")).toBeTruthy();
    expect(found("Not as expected").getByText(`Since ${when(LAST)}`)).toBeTruthy();
    expect(
      found("Not measurable").getByText("The DNS didn't answer about the TXT record of shop.example."),
    ).toBeTruthy();
    expect(found("As expected").getByText("/ answers 200, as expected.")).toBeTruthy();
    expect(found("As expected").getByText(`Since ${when(EARLIER)}`)).toBeTruthy();

    expect(main.getByText(/1 as expected, 1 not, 1 not measured/)).toBeTruthy();
    expect(main.getByRole("link", { name: "www.shop.example" }).getAttribute("href")).toBe(
      "https://www.shop.example",
    );
    expect(main.getByText("0 */6 * * *")).toBeTruthy();
    expect(main.getByText("Ticket 12")).toBeTruthy();
    expect(main.getByRole("link", { name: "shop" }).getAttribute("href")).toBe("/projects/shop");
    // Nothing was changed after that reading.
    expect(main.queryByText(/This site was changed here after its last reading/)).toBeNull();
  });

  it("is written in the language of who reads it", async () => {
    await i18n.changeLanguage("fr");
    installFakeServer({
      ...VERSIONS,
      "GET /outside-sites/s1": broken,
      "GET /outside-sites/s1/readings": readings(now),
    });
    renderApp(PAGE);
    const wrong = within(await screen.findByRole("region", { name: "Pas comme attendu" }));
    expect(wrong.getByText("/admin est ouverte : elle répond 200.")).toBeTruthy();
    expect(wrong.getByText(`Depuis le ${when(LAST)}`)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Lire maintenant" })).toBeTruthy();
    expect(screen.getByText(/1 comme attendu, 1 en écart, 1 non mesuré/)).toBeTruthy();
  });

  it("follows a reading that is asked for, and shows what it found", async () => {
    const server = installFakeServer({
      ...VERSIONS,
      "GET /outside-sites/s1": broken,
      "GET /outside-sites/s1/readings": readings(now),
      "POST /outside-sites/s1/readings": () => {
        server.set({ "GET /outside-sites/s1": { ...broken, reading: { actionId: "a1" } } });
        return withStatus(202, action());
      },
    });
    const app = renderApp(PAGE);
    await screen.findByText("/admin is open: it answers 200.", { selector: "span" });
    const button = screen.getByRole("button", { name: "Read now" });
    expect(isOff(button)).toBe(false);
    fireEvent.click(button);
    expect(await screen.findByText("Being read")).toBeTruthy();
    await waitFor(() => expect(button.getAttribute("aria-busy")).toBeNull());
    expect(isOff(button)).toBe(true);
    fireEvent.focus(button);
    expect((await screen.findByRole("tooltip")).textContent).toContain("This site is being read. Wait");
    // Nothing of that keeps somebody from changing it, or from removing it.
    expect(screen.getByRole("link", { name: "Change" })).toBeTruthy();
    expect(isOff(screen.getByRole("button", { name: "Remove" }))).toBe(false);
    fireEvent.click(button);
    expect(server.calls.filter(({ method }) => method === "POST")).toHaveLength(1);

    const later = "2026-05-04T10:00:00.000Z";
    const fixed = { ...closed, since: later, changed: true };
    server.set({
      "GET /outside-sites/s1": { ...broken, last: last({ at: later, held: 1 }) },
      "GET /outside-sites/s1/readings": readings(
        reading({ id: 4, at: later, until: later, findings: [fixed] }),
        now,
      ),
    });
    app.emit(actionsTopic, action({ status: "succeeded", finishedAt: later }));
    expect(await screen.findByText("Shop was read")).toBeTruthy();
    const held = within(await screen.findByRole("region", { name: "As expected" }));
    expect(await held.findByText("/admin is closed: it answers 403.")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Not as expected" })).toBeNull();
    expect(isOff(screen.getByRole("button", { name: "Read now" }))).toBe(false);
  });

  it("can't be read, changed or removed while the program on its server is at work", async () => {
    const server = installFakeServer({
      ...VERSIONS,
      "GET /outside-sites/s1": { ...broken, atWork: "a9" },
      "GET /outside-sites/s1/readings": readings(now),
    });
    const app = renderApp(PAGE);
    expect(await screen.findByText("Program at work")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Change" })).toBeNull();
    const buttons = ["Read now", "Change", "Remove"].map((name) => screen.getByRole("button", { name }));
    for (const button of buttons) {
      expect(isOff(button), button.textContent ?? "").toBe(true);
      fireEvent.focus(button);
      expect((await screen.findByRole("tooltip")).textContent).toContain(
        "The program on its server is at work.",
      );
      fireEvent.blur(button);
      fireEvent.click(button);
    }
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(server.calls.every(({ method }) => method === "GET")).toBe(true);

    server.set({ "GET /outside-sites/s1": broken });
    app.emit(actionsTopic, action({ id: "a9", type: "outside.version", status: "succeeded" }));
    expect(await screen.findByRole("link", { name: "Change" })).toBeTruthy();
    expect(isOff(screen.getByRole("button", { name: "Remove" }))).toBe(false);
  });

  it("says why a reading can't begin, or didn't end", async () => {
    let answer: unknown = withStatus(409, refusal("outside_site_busy", "Shop is being read."));
    installFakeServer({
      ...VERSIONS,
      "GET /outside-sites/s1": broken,
      "GET /outside-sites/s1/readings": readings(now),
      "POST /outside-sites/s1/readings": () => answer,
    });
    const app = renderApp(PAGE);
    fireEvent.click(await screen.findByRole("button", { name: "Read now" }));
    expect(await screen.findByText("Shop could not be read")).toBeTruthy();
    expect(screen.getByText(/Try again once that is over\./)).toBeTruthy();

    answer = withStatus(202, action());
    await waitFor(() => expect(isOff(screen.getByRole("button", { name: "Read now" }))).toBe(false));
    press("Read now");
    await waitFor(() => expect(isOff(screen.getByRole("button", { name: "Read now" }))).toBe(false));
    app.emit(actionsTopic, action({ status: "failed", error: "The server was restarted." }));
    expect(await screen.findByText("The server was restarted.")).toBeTruthy();
  });

  it("tells its history, a page at a time", async () => {
    const asked: (string | null)[] = [];
    const before = "2026-05-03T09:00:00.000Z";
    const first = "2026-05-01T09:00:00.000Z";
    installFakeServer({
      ...VERSIONS,
      "GET /outside-sites/s1": broken,
      "GET /outside-sites/s1/readings": (_: unknown, url: URL) => {
        const from = url.searchParams.get("before");
        asked.push(from);
        return from === null
          ? { readings: [now, reading({ id: 2, at: EARLIER, until: before, times: 5 })], next: 2 }
          : readings(reading({ id: 1, at: first, until: first }));
      },
    });
    renderApp(PAGE);
    const history = within(await screen.findByRole("region", { name: "History" }));
    const lines = () =>
      history.getAllByRole("listitem").filter(({ parentElement }) => parentElement?.tagName === "OL");
    expect(lines()).toHaveLength(2);
    const [newest, held] = lines().map((line) => within(line));
    expect(newest?.getByText("Not as expected")).toBeTruthy();
    expect(newest?.getByText("/admin is open: it answers 200.")).toBeTruthy();
    // Only what went from one state to another.
    expect(newest?.queryByText("/ answers 200, as expected.")).toBeNull();
    expect(newest?.getByText("1 reading")).toBeTruthy();
    expect(held?.getByText("5 readings")).toBeTruthy();
    expect(held?.getByText(`From ${when(EARLIER)} to ${when(before)}`)).toBeTruthy();
    expect(held?.getByText(/^No change of state/)).toBeTruthy();

    press("Load more", history);
    await waitFor(() => expect(lines()).toHaveLength(3));
    expect(asked).toEqual([null, "2"]);
    expect(within(lines()[2] as HTMLElement).getByText("First reading.")).toBeTruthy();
    expect(history.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("says that nothing is known yet of one that was never read", async () => {
    const server = installFakeServer({ ...VERSIONS, "GET /outside-sites/s1": site() });
    renderApp(PAGE);
    expect(await screen.findByRole("heading", { name: "Nothing is known of this site yet" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "History" })).toBeNull();
    expect(server.calls.some(({ path }) => path.endsWith("/readings"))).toBe(false);
  });

  it("says when what was found may be about something else than what is expected now", async () => {
    installFakeServer({
      ...VERSIONS,
      "GET /outside-sites/s1": { ...broken, changedAt: "2026-05-04T09:30:00.000Z" },
      "GET /outside-sites/s1/readings": readings(now),
    });
    renderApp(PAGE);
    expect(await screen.findByText(/This site was changed here after its last reading/)).toBeTruthy();
  });

  it("says why it can't be shown, and tries again", async () => {
    const server = installFakeServer(VERSIONS);
    renderApp(PAGE);
    const again = await screen.findByRole("button", { name: "Try again" });
    server.set({ "GET /outside-sites/s1": site() });
    fireEvent.click(again);
    expect(await screen.findByRole("heading", { name: "Shop" })).toBeTruthy();
  });

  it("is left once its site is removed", async () => {
    const server = installFakeServer({
      ...VERSIONS,
      "GET /outside-sites": { sites: [] },
      "GET /outside-sites/s1": site(),
      "DELETE /outside-sites/s1": new Response(null, { status: 204 }),
    });
    const app = renderApp(PAGE);
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    press("Remove", await dialog());
    await expectLocation(app, LIST);
    expect(await screen.findByText("Shop was removed")).toBeTruthy();
    expect(server.calls.filter(({ method }) => method === "DELETE")).toHaveLength(1);
  });
});

describe("the form of a site", () => {
  const saved = site({ id: "s2" });

  it("adds a site with all that is expected of it", async () => {
    const server = installFakeServer({
      ...PROJECTS,
      "POST /outside-sites": withStatus(201, saved),
      "GET /outside-sites/s2": saved,
    });
    const app = renderApp(NEW);
    await screen.findByRole("heading", { name: "New site" });
    type("Name", "Shop");
    type("Address", " WWW.Shop.example ");
    await pick("Project", "shop");
    type("Reference", "Ticket 12");
    type("Witness page", "/health");
    type("Schedule", "0 */6 * * *");
    fireEvent.click(screen.getByRole("switch", { name: "Tell when something changes" }));

    type("Closed addresses", "/admin\n\n/private");
    press("Add a page");
    type("Address, page 1", "/");
    type("Texts that should be there, page 1", "Welcome\nContact");
    type("Texts that should not be there, page 1", "Warning");
    press("Add a page");
    type("Address, page 2", "/gone");
    type("Status, page 2", "410");
    press("Add a redirect");
    type("From, redirect 1", "/old");
    type("To, redirect 1", "/new");
    press("Add a header");
    type("Name, header 1", "Cache-Control");
    await pick("Rule, header 1", "Contains");
    type("Text, header 1", "max-age");
    type("Addresses, header 1", "/\n/cart");
    // One that is started and left alone is not sent.
    press("Add a header");
    fireEvent.click(screen.getByRole("checkbox", { name: "Visitors are sent to https" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "The certificate is valid" }));
    type("Days left, at least", "21");
    press("Add a record");
    await pick("Type, record 1", "CAA");
    type("Name, record 1", "shop.example");
    press("Add a site");

    await expectLocation(app, `${LIST}/s2`);
    expect(await screen.findByText("Shop was added")).toBeTruthy();
    const sent = server.calls.find(({ method }) => method === "POST");
    expect(sent?.path).toBe("/outside-sites");
    // As the panel would keep it.
    expect(saveOutsideSiteRequest.parse(sent?.body)).toEqual({
      host: "www.shop.example",
      name: "Shop",
      project: "shop",
      reference: "Ticket 12",
      witness: "/health",
      schedule: "0 */6 * * *",
      notify: false,
      expectations: [
        { kind: "closed", path: "/admin" },
        { kind: "closed", path: "/private" },
        { kind: "page", path: "/", status: 200, contains: ["Welcome", "Contact"], lacks: ["Warning"] },
        { kind: "page", path: "/gone", status: 410, contains: [], lacks: [] },
        { kind: "redirect", path: "/old", to: "/new" },
        {
          kind: "header",
          path: "/",
          name: "cache-control",
          rule: "contains",
          value: "max-age",
          plain: false,
        },
        {
          kind: "header",
          path: "/cart",
          name: "cache-control",
          rule: "contains",
          value: "max-age",
          plain: false,
        },
        { kind: "https_only" },
        { kind: "certificate", days: 21 },
        { kind: "dns", type: "CAA", name: "shop.example", rule: "present" },
      ],
    });
  });

  it("fills in what is ready to use, and lets it be corrected", async () => {
    installFakeServer(PROJECTS);
    renderApp(NEW);
    const records = await screen.findByRole("button", { name: "Mail and certificate records" });
    expect(isOff(records)).toBe(true);
    type("Address", "www.shop.example");
    expect(isOff(records)).toBe(false);
    fireEvent.click(records);
    const textIn = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value;
    expect([1, 2, 3].map((n) => textIn(`Name, record ${n}`))).toEqual([
      "shop.example",
      "_dmarc.shop.example",
      "shop.example",
    ]);
    expect(textIn("Text, record 2")).toBe("v=DMARC1");
    // The third only has to be there.
    expect(screen.queryByLabelText("Text, record 3")).toBeNull();
    expect(isOff(records)).toBe(true);

    press("Security headers");
    press("No version given away");
    expect(screen.getAllByLabelText(/^Name, header/)).toHaveLength(8);
    expect(textIn("Name, header 1")).toBe("strict-transport-security");
    expect((screen.getByLabelText("Plain http, header 8") as HTMLInputElement).checked).toBe(true);
    type("Addresses, header 1", "/cart");
    press("Remove header 2");
    expect(screen.getAllByLabelText(/^Name, header/)).toHaveLength(7);
    expect(isOff(screen.getByRole("button", { name: "Security headers" }))).toBe(false);
  });

  it("says what is wrong where it is, before it sends anything", async () => {
    const server = installFakeServer(PROJECTS);
    renderApp(NEW);
    await screen.findByRole("heading", { name: "New site" });
    expect(problemOf("Name")).toBeUndefined();
    press("Add a site");
    await waitFor(() => expect(problemOf("Name")).toBe("Give it a name, of 64 characters at most."));
    expect(problemOf("Address")).toBe("Enter the name alone, such as www.shop.example.");
    expect(screen.getByRole("alert").textContent).toContain("Expect one thing at least.");

    type("Name", "Shop");
    type("Address", "www.shop.example");
    type("Schedule", "*/5 * * * *");
    press("Add a page");
    type("Address, page 1", "about");
    press("Add a header");
    type("Name, header 1", "server");
    type("Addresses, header 1", "/\n/a b");
    press("Add a site");
    await waitFor(() =>
      expect(problemOf("Address, page 1")).toBe(
        "Enter an address of the site as a browser asks for it. It starts with /.",
      ),
    );
    expect(problemOf("Name")).toBeUndefined();
    expect(problemOf("Schedule")).toMatch(/fifteen minutes at least/);
    expect(problemOf("Addresses, header 1")).toMatch(/^\/a b: /);
    expect(screen.queryByRole("alert")).toBeNull();
    // Each one goes as soon as it is put right.
    type("Address, page 1", "/about");
    expect(problemOf("Address, page 1")).toBeUndefined();
    expect(server.calls.some(({ method }) => method === "POST")).toBe(false);
  });

  it("puts what the panel refuses where it was written", async () => {
    let answer: unknown = withStatus(
      400,
      refusal("validation_failed", "Some fields are not valid.", {
        name: "Another site has this name",
        "expectations.0.path": "Must start with /",
        "expectations.3.path": "Write it as a browser asks for it",
      }),
    );
    installFakeServer({ ...PROJECTS, "POST /outside-sites": () => answer });
    renderApp(NEW);
    await screen.findByRole("heading", { name: "New site" });
    type("Name", "Shop");
    type("Address", "www.shop.example");
    type("Closed addresses", "/admin");
    press("Add a page");
    type("Address, page 1", "/");
    press("Add a header");
    type("Name, header 1", "server");
    type("Addresses, header 1", "/\n/cart");
    press("Add a site");
    await waitFor(() => expect(problemOf("Name")).toBe("Another site has this name."));
    expect(problemOf("Closed addresses")).toMatch(/^\/admin: /);
    expect(problemOf("Addresses, header 1")).toMatch(/^\/cart: /);
    expect(problemOf("Address, page 1")).toBeUndefined();
    expect(screen.getByRole("alert").textContent).toContain("Some fields need your attention.");

    type("Name", "Shop 2");
    expect(problemOf("Name")).toBeUndefined();
    expect(problemOf("Addresses, header 1")).toMatch(/^\/cart: /);

    answer = withStatus(409, refusal("outside_sites_full", "This panel looks at 200 sites already."));
    press("Add a site");
    expect(await screen.findByText(/already looks at as many sites elsewhere as it can/)).toBeTruthy();
    expect(problemOf("Addresses, header 1")).toBeUndefined();
  });

  it("changes a site from what is known of it, and goes back to its page", async () => {
    const known = site({
      project: "blog",
      reference: "Ticket 12",
      expectations: [
        { kind: "closed", path: "/admin" },
        { kind: "header", path: "/", name: "server", rule: "no_version", plain: false },
        { kind: "header", path: "/cart", name: "server", rule: "no_version", plain: false },
        { kind: "certificate", days: 30 },
      ],
    });
    const server = installFakeServer({
      ...PROJECTS,
      "GET /outside-sites/s1": known,
      "PUT /outside-sites/s1": () => {
        server.set({ "GET /outside-sites/s1": { ...known, name: "Shop front" } });
        return { ...known, name: "Shop front" };
      },
    });
    const app = renderApp(`${PAGE}/edit`);
    expect(await screen.findByRole("heading", { name: "Change Shop" })).toBeTruthy();
    expect((screen.getByLabelText("Addresses, header 1") as HTMLTextAreaElement).value).toBe("/\n/cart");
    expect((screen.getByLabelText("Days left, at least") as HTMLInputElement).value).toBe("30");
    expect(screen.getByRole("combobox", { name: "Project" }).textContent).toBe("blog");

    type("Address", "shop.example");
    expect(screen.getByText(/its history starts again once this is saved/)).toBeTruthy();
    type("Address", "www.shop.example");
    expect(screen.queryByText(/its history starts again once this is saved/)).toBeNull();

    type("Name", "Shop front");
    await pick("Project", "None");
    press("Save");
    await expectLocation(app, PAGE);
    expect(await screen.findByText("Shop front was changed")).toBeTruthy();
    const { host, witness, schedule, notify, reference, expectations } = known;
    expect(server.calls.find(({ method }) => method === "PUT")?.body).toEqual({
      host,
      name: "Shop front",
      project: null,
      reference,
      witness,
      schedule,
      notify,
      expectations,
    });
    expect(await screen.findByRole("heading", { name: "Shop front" })).toBeTruthy();
  });

  it("changes nothing when it is left", async () => {
    const server = installFakeServer({ ...PROJECTS, "GET /outside-sites/s1": site() });
    const app = renderApp(`${PAGE}/edit`);
    fireEvent.click(await screen.findByRole("link", { name: "Cancel" }));
    await expectLocation(app, PAGE);
    expect(server.calls.some(({ method }) => method === "PUT")).toBe(false);
  });
});

describe("the rest of the panel", () => {
  async function openPalette() {
    // The palette comes with this link, once the panel knows what the account can reach.
    await screen.findByRole("link", { name: /See past activity/ });
    fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    return within(await screen.findByRole("dialog", { name: "Command palette" }));
  }

  it("leads an administrator to these sites from the palette", async () => {
    installFakeServer({ ...PROJECTS, "GET /outside-sites": { sites: [site()] } });
    const app = renderApp("/");
    const palette = await openPalette();
    fireEvent.change(palette.getByRole("combobox"), { target: { value: "surveillance" } });
    fireEvent.click(await palette.findByRole("option", { name: /Sites elsewhere/ }));
    await expectLocation(app, LIST);
  });

  it("keeps them out of the palette of anybody else", async () => {
    installFakeServer({
      "GET /auth/session": { ...SIGNED_IN, user: { ...SIGNED_IN.user, role: "member", hostAdmin: false } },
      "GET /projects": { projects: [], viewer: { admin: false, canCreate: false } },
    });
    renderApp("/");
    const palette = await openPalette();
    expect(palette.getAllByRole("option").length).toBeGreaterThan(0);
    expect(palette.queryByRole("option", { name: /Sites elsewhere/ })).toBeNull();
    // Its state outlives the page, so it would be open in the next test too.
    fireEvent.click(palette.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("names what is done with these sites in the activity", async () => {
    installFakeServer({
      "GET /actions": {
        items: [
          action({ status: "succeeded" }),
          action({ id: "a2", type: "outside.save", status: "succeeded" }),
          action({ id: "a3", type: "outside.remove", status: "succeeded" }),
          action({ id: "a4", type: "outside.deliver", status: "running", phase: "outside-back" }),
          action({ id: "a5", type: "outside.version", status: "succeeded" }),
          action({ id: "a6", type: "outside.program", status: "succeeded" }),
        ],
        nextCursor: null,
      },
    });
    renderApp("/activity");
    const main = within(await screen.findByRole("main"));
    expect(await main.findByText("Site elsewhere read")).toBeTruthy();
    expect(main.getByText("Site elsewhere added or changed")).toBeTruthy();
    expect(main.getByText("Site elsewhere removed")).toBeTruthy();
    expect(main.getByText("Version of a site elsewhere put online")).toBeTruthy();
    expect(main.getByText(/Bringing the version before back/)).toBeTruthy();
    expect(main.getByText("Version of a site elsewhere asked for")).toBeTruthy();
    expect(main.getByText("Program of a site elsewhere changed")).toBeTruthy();
  });

  it("lets a channel be told of them or not", async () => {
    const channel = {
      id: "c1",
      name: "Hook",
      type: "webhook",
      target: "hooks.example.com",
      hasSecret: false,
      config: { type: "webhook" },
      events: defaultNotificationEvents,
      createdAt: EARLIER,
      lastDeliveryAt: null,
      lastDeliveryOk: null,
    };
    const server = installFakeServer({
      "GET /notifications/channels": {
        channels: [channel],
        settings: { allowPrivateDestinations: false },
        canChangeSettings: true,
      },
      "GET /notifications/deliveries": { deliveries: [] },
      "PUT /notifications/channels/c1": channel,
    });
    renderApp("/settings/server/notifications");
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const asked = await dialog();
    const box = asked.getByRole("checkbox", {
      name: "Sites elsewhere that are not as expected, or as expected again",
    }) as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    press("Save", asked);
    await waitFor(() =>
      expect(server.calls.find(({ method }) => method === "PUT")?.body).toMatchObject({
        events: { ...defaultNotificationEvents, outsideSite: false },
      }),
    );
  });
});

describe("no structural accessibility problem", () => {
  it("in the list", async () => {
    installFakeServer({
      "GET /outside-sites": {
        sites: [site({ last: last(), project: "shop" }), site({ id: "s2", name: "Blog" })],
      },
    });
    renderApp(LIST);
    await screen.findByRole("table");
    await expectNoViolation();
  });

  it("on the page of a site", async () => {
    installFakeServer({
      ...VERSIONS,
      "GET /outside-sites/s1": site({ last: last({ verdict: "broken", broken: 1, unmeasured: 1 }) }),
      "GET /outside-sites/s1/readings": readings(
        reading({ id: 3, verdict: "broken", findings: [answers, silent, open] }),
      ),
    });
    renderApp(PAGE);
    await screen.findByRole("region", { name: "History" });
    await expectNoViolation();
  });

  it("in the form, with a row of each kind and what is wrong in them", async () => {
    installFakeServer(PROJECTS);
    renderApp(NEW);
    await screen.findByRole("heading", { name: "New site" });
    for (const name of ["Add a page", "Add a redirect", "Add a header", "Add a record"]) {
      press(name);
    }
    type("Status, page 1", "42");
    type("From, redirect 1", "old");
    fireEvent.click(screen.getByRole("checkbox", { name: "The certificate is valid" }));
    type("Days left, at least", "0");
    press("Add a site");
    await waitFor(() => expect(problemOf("Status, page 1")).toBeTruthy());
    await expectNoViolation();
  });
});
