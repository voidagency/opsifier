// @vitest-environment jsdom
import "../../testing/browser-stubs";
import {
  actionsTopic,
  type OutsideLogCount,
  type OutsideLogNumbers,
  type OutsideProgramState,
  type OutsideSite,
  outsideLogRequest,
} from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../../i18n";
import * as downloads from "../../lib/download";
import { formatDateTime } from "../../lib/format";
import { type FakeRoute, installFakeServer, renderApp, resetApp, withStatus } from "../../testing/appHarness";
import { program, state } from "../outside-deliveries/testing";
import {
  action,
  dialog,
  EARLIER,
  expectNoViolation,
  isOff,
  LAST,
  press,
  problemOf,
  refusal,
  site,
  type,
} from "../outside-sites/testing";
import { siteLogCountsQuery } from "./api";

afterEach(async () => {
  resetApp();
  vi.restoreAllMocks();
  await i18n.changeLanguage("en");
});

const SITE = "/settings/outside-sites/s1";
const API = "/outside-sites/s1";

const numbers = (more: Partial<OutsideLogNumbers> = {}): OutsideLogNumbers => ({
  lines: 2400,
  read: 2400,
  first: "2026-05-01T22:00:03.000Z",
  last: "2026-05-04T08:59:00.000Z",
  days: [
    {
      date: "2026-05-02",
      from: "2026-05-01T22:00:00.000Z",
      until: "2026-05-02T22:00:00.000Z",
      seen: 1540,
      answers: { 200: 1520, 404: 20 },
    },
    {
      date: "2026-05-03",
      from: "2026-05-02T22:00:00.000Z",
      until: "2026-05-03T22:00:00.000Z",
      seen: 803,
      answers: { 200: 800, 500: 3 },
    },
  ],
  paths: [{ path: "/shop/*", days: [{ 200: 12 }, { 200: 4, 500: 3 }] }],
  missing: [
    { path: "/old", count: 15 },
    { path: "/older", count: 2 },
  ],
  others: 3,
  ...more,
});
const count = (more: Partial<OutsideLogCount> = {}): OutsideLogCount => ({
  id: "c1",
  status: "counted",
  reason: null,
  params: {},
  from: "2026-05-01T22:00:00.000Z",
  until: "2026-05-03T22:00:00.000Z",
  dates: { first: "2026-05-02", last: "2026-05-03" },
  timeZone: "Europe/Paris",
  except: [],
  agent: null,
  paths: ["/shop/*"],
  note: null,
  askedBy: "ada@example.com",
  at: EARLIER,
  endedAt: LAST,
  numbers: numbers(),
  ...more,
});
const running = count({ id: "c2", status: "running", numbers: null, endedAt: null, at: LAST });

const counting = (more: Partial<OutsideProgramState> = {}) => state({ counts: true, ...more });
const onSite = (
  counts: OutsideLogCount[],
  standing: OutsideProgramState | null = counting(),
  more: Partial<OutsideSite> = {},
): FakeRoute => ({
  [`GET ${API}`]: site(more),
  [`GET ${API}/deliveries`]: { program: standing, deliveries: [] },
  [`GET ${API}/log-counts`]: { program: standing, counts },
  [`GET ${API}/handovers`]: { handovers: [] },
});
const sent = (server: ReturnType<typeof installFakeServer>) =>
  server.calls.filter(({ method }) => method !== "GET");

const logs = async () => within(await screen.findByRole("region", { name: "Access log" }));
const rowOf = async (sentence: string | RegExp) =>
  within((await (await logs()).findByText(sentence)).closest("li") as HTMLElement);
/** A table as it reads, one line a row. */
const tableOf = (row: Awaited<ReturnType<typeof rowOf>>, name: string) =>
  within(row.getByRole("table", { name }))
    .getAllByRole("row")
    .map((one) => [...one.children].map(({ textContent }) => textContent).join(" | "));

describe("what the access log of a site says", () => {
  it("is nowhere for a site that is only looked at", async () => {
    installFakeServer(onSite([], null));
    renderApp(SITE);
    expect(await screen.findByRole("link", { name: "Set up its program" })).toBeTruthy();
    expect(screen.queryByText(/access log of this site/)).toBeNull();
    expect(screen.queryByRole("region", { name: "Access log" })).toBeNull();
  });

  it("can be set up where a program only puts versions online", async () => {
    installFakeServer(onSite([], state()));
    renderApp(SITE);
    const link = await screen.findByRole("link", { name: "Say how to read it" });
    expect(link.getAttribute("href")).toBe(`${SITE}/program`);
    expect(screen.queryByRole("region", { name: "Access log" })).toBeNull();
  });

  it("is all there is on the page of a site whose program only counts", async () => {
    installFakeServer(onSite([], counting({ delivers: false })));
    renderApp(SITE);
    expect((await logs()).getByText("Nothing was counted yet.")).toBeTruthy();
    const about = within(await screen.findByRole("region", { name: "Program" }));
    expect(about.getByText("Ready")).toBeTruthy();
    for (const name of ["Put a version online", "Ask which one runs"]) {
      expect(screen.queryByRole("button", { name }), name).toBeNull();
    }
    for (const word of ["Runs", "Versions allowed", "No version was put online from here yet."]) {
      expect(screen.queryByText(word), word).toBeNull();
    }
  });

  it("is said in a sentence, with the numbers under it", async () => {
    installFakeServer(onSite([count({ note: "Ticket 12" }), count({ id: "c0" })]));
    renderApp(SITE);
    const [first, second] = (await logs()).getAllByRole("listitem").filter((one) => one.closest("ol"));
    const row = within(first as HTMLElement);
    expect(row.getByText("from 2 May 2026 to 3 May 2026")).toBeTruthy();
    expect(row.getByText("Europe/Paris")).toBeTruthy();
    expect(row.getByText("2,343 answers: 200 (2,320), 404 (20), 500 (3).")).toBeTruthy();
    expect(row.getByText(`ada@example.com, on ${formatDateTime(EARLIER, "en")} · Ticket 12`)).toBeTruthy();
    expect(row.getByText("Counted").closest("[data-state]")?.getAttribute("data-state")).toBe("running");

    expect(tableOf(row, "Day by day")).toEqual([
      "Day | 200 | 404 | 500",
      "2 May 2026 | 1,520 | 20 | 0",
      "3 May 2026 | 800 | 0 | 3",
    ]);
    expect(tableOf(row, "Addresses counted one by one")).toEqual(["Address | 200 | 500", "/shop/* | 16 | 3"]);
    expect(tableOf(row, "Not found most often")).toEqual([
      "Address | Times",
      "/old | 15",
      "/older | 2",
      "Others | 3",
    ]);
    // Those of an older one are there on demand.
    const older = within(second as HTMLElement);
    expect(older.queryByRole("table")).toBeNull();
    const button = older.getByRole("button", { name: "Numbers" });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(older.getAllByRole("table")).toHaveLength(3);
    fireEvent.click(row.getByRole("button", { name: "Numbers" }));
    expect(row.queryByRole("table")).toBeNull();
    await expectNoViolation();
  });

  it("is a sentence alone when that is all there is to say", async () => {
    const [day] = numbers().days;
    const alone = numbers({ days: day === undefined ? [] : [day], paths: [], missing: [], others: 0 });
    const dates = { first: "2026-05-02", last: "2026-05-02" };
    installFakeServer(onSite([count({ dates, until: "2026-05-02T22:00:00.000Z", numbers: alone })]));
    renderApp(SITE);
    const row = await rowOf("1,540 answers: 200 (1,520), 404 (20).");
    expect(row.getByText("2 May 2026")).toBeTruthy();
    expect(row.queryByRole("button", { name: "Numbers" })).toBeNull();
    expect(row.getByRole("button", { name: "CSV" })).toBeTruthy();
  });

  it("never lets a number pass for more than it is", async () => {
    const late = numbers({ first: "2026-05-03T06:00:00.000Z" });
    const part = count({
      numbers: late,
      agent: "Googlebot",
      except: [{ from: "2026-05-03T07:00:00.000Z", until: "2026-05-03T07:10:00.000Z" }],
    });
    installFakeServer(onSite([part]));
    renderApp(SITE);
    const row = await rowOf("2,343 answers: 200 (2,320), 404 (20), 500 (3).");
    const word = row.getByText("Counted, but something may be missing");
    expect(word.closest("[data-state]")?.getAttribute("data-state")).toBe("degraded");
    expect(
      row.getByText(/^The log only begins on 3 May 2026 at 08:00: what came before is missing/),
    ).toBeTruthy();
    expect(row.getByText("Only what calls itself “Googlebot”.")).toBeTruthy();
    expect(row.getByText("Leaving out from 3 May 2026 at 09:00 to 3 May 2026 at 09:10.")).toBeTruthy();
  });

  it("has no zero for a day that its log says nothing of", async () => {
    const [first, second] = numbers().days;
    const days =
      first === undefined || second === undefined ? [] : [{ ...first, seen: 0, answers: {} }, second];
    // Somebody came on that other day, though nobody by this name.
    const quiet = {
      ...days[1],
      seen: 7,
      answers: {},
      date: "2026-05-04",
    } as OutsideLogNumbers["days"][number];
    installFakeServer(
      onSite([count({ numbers: numbers({ days: [...days, quiet], paths: [], missing: [] }) })]),
    );
    renderApp(SITE);
    const row = await rowOf("803 answers: 200 (800), 500 (3).");
    expect(tableOf(row, "Day by day")).toEqual([
      "Day | 200 | 500",
      "2 May 2026 | – | –",
      "3 May 2026 | 800 | 3",
      "4 May 2026 | 0 | 0",
    ]);
  });

  it("says why there is none, and stays once the program is gone", async () => {
    const failed = count({
      status: "failed",
      reason: "command_failed",
      params: { exitCode: 2, minutes: 15 },
      numbers: null,
    });
    installFakeServer(onSite([failed], null));
    renderApp(SITE);
    const row = await rowOf("Nothing was counted: the command that reads the log failed, with code 2.");
    expect(row.getByText("Not counted")).toBeTruthy();
    for (const name of ["Numbers", "CSV", "Stop"]) {
      expect(row.queryByRole("button", { name }), name).toBeNull();
    }
    expect(screen.queryByRole("button", { name: "Count some days" })).toBeNull();
  });

  it("is a file for a spreadsheet, named after the site and the days", async () => {
    const kept = vi.spyOn(downloads, "downloadCsv").mockImplementation(() => undefined);
    const dated = { from: "2026-05-02T08:00:00.000Z", dates: null };
    installFakeServer(
      onSite([count(), count({ id: "c0", ...dated })], counting(), { name: "Café de Paris" }),
    );
    renderApp(SITE);
    const buttons = await (await logs()).findAllByRole("button", { name: "CSV" });
    for (const button of buttons) {
      fireEvent.click(button);
    }
    expect(kept.mock.calls.map(([name]) => name)).toEqual([
      "cafe-de-paris-2026-05-02-2026-05-03.csv",
      "cafe-de-paris-2026-05-02t08-00-00-000z-2026-05-03t22-00-00-000z.csv",
    ]);
    expect(kept.mock.calls[0]?.[1]).toContain('"address","2026-05-03",');
  });

  it("shows the last three, and the others on demand", async () => {
    const all = Array.from({ length: 5 }, (_, index) =>
      count({
        id: `c${index}`,
        note: `No. ${index}`,
        numbers: numbers({ days: [], paths: [], missing: [] }),
      }),
    );
    installFakeServer(onSite(all));
    renderApp(SITE);
    const list = within(await screen.findByRole("list", { name: "What was counted" }));
    expect(list.getAllByRole("listitem")).toHaveLength(3);
    press("Show 2 more");
    expect(list.getAllByRole("listitem")).toHaveLength(5);
  });

  it("says why it can't be shown, and tries again", async () => {
    const server = installFakeServer({
      ...onSite([]),
      [`GET ${API}/log-counts`]: withStatus(500, refusal("internal", "Something went wrong.")),
    });
    renderApp(SITE);
    const again = await screen.findByRole("button", { name: "Try again" });
    server.set(onSite([count()]));
    fireEvent.click(again);
    expect((await logs()).getByText("Counted")).toBeTruthy();
  });

  it("is only asked for again while something is being counted", () => {
    const pace = (isAtWork: boolean, counts?: OutsideLogCount[]) =>
      (siteLogCountsQuery("s1", isAtWork).refetchInterval as unknown as (query: unknown) => unknown)({
        state: { data: counts === undefined ? undefined : { program: null, counts } },
      });
    expect([pace(false), pace(false, [count()]), pace(false, [running, count()]), pace(true, [])]).toEqual([
      false,
      false,
      3_000,
      3_000,
    ]);
  });
});

describe("counting some days", () => {
  it("asks for the days that were chosen, and tells how it ended in the reader's language", async () => {
    await i18n.changeLanguage("fr");
    const server = installFakeServer({
      ...onSite([], counting(), { name: "Gazette" }),
      [`POST ${API}/log-counts`]: (body: unknown) => {
        outsideLogRequest.parse(body);
        server.set(onSite([running], counting(), { name: "Gazette", atWork: "c2" }));
        return action({ id: "c2", type: "outside.count" });
      },
    });
    const app = renderApp(SITE);
    fireEvent.click(await screen.findByRole("button", { name: "Compter des jours" }));
    const asked = await dialog();
    expect(asked.getByText("Compter ce que dit le journal de Gazette")).toBeTruthy();
    type("Premier jour", "2026-05-02");
    // One day is what is wanted most often.
    expect((screen.getByLabelText("Dernier jour") as HTMLInputElement).value).toBe("2026-05-02");
    type("Dernier jour", "2026-05-03");
    type("Fuseau horaire", "Europe/Paris");
    type("Adresses à compter une à une", "/shop/*\n/contact\n");
    type("Un seul programme", "Googlebot");
    press("Compter", asked);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent(server)).toMatchObject([
      {
        path: `${API}/log-counts`,
        body: {
          from: "2026-05-02",
          until: "2026-05-03",
          timeZone: "Europe/Paris",
          paths: ["/shop/*", "/contact"],
          agent: "Googlebot",
          note: null,
        },
      },
    ]);
    const section = within(await screen.findByRole("region", { name: "Journal d'accès" }));
    expect(await section.findByText("Relevé en cours")).toBeTruthy();
    expect(
      section.getByText(/^Le programme posé sur le serveur du site passe une fois par minute/),
    ).toBeTruthy();
    expect(isOff(section.getByRole("button", { name: "Compter des jours" }))).toBe(true);

    server.set(onSite([count({ id: "c2" })], counting(), { name: "Gazette" }));
    app.emit(actionsTopic, action({ id: "c2", type: "outside.count", status: "succeeded" }));
    const sentence = "2 343 réponses : 200 (2 320), 404 (20), 500 (3).";
    // On the page, and in the corner for whoever went elsewhere in the meantime.
    await waitFor(() => expect(screen.getAllByText(sentence)).toHaveLength(2));
  });

  it("says what is wrong before anything is asked, and what the panel refuses after", async () => {
    let answer: unknown = withStatus(
      400,
      refusal("validation_failed", "Some fields need attention.", { from: "This is yet to come" }),
    );
    const server = installFakeServer({ ...onSite([]), [`POST ${API}/log-counts`]: () => answer });
    renderApp(SITE);
    fireEvent.click(await screen.findByRole("button", { name: "Count some days" }));
    const asked = await dialog();
    type("First day", "2026-05-02");
    type("Last day", "2026-05-01");
    press("Count them", asked);
    await waitFor(() => expect(problemOf("Last day")).toBe("The last day comes after the first one."));
    type("Last day", "2026-05-02");
    type("Addresses to count one by one", "/a\nshop");
    press("Count them", asked);
    await waitFor(() =>
      expect(problemOf("Addresses to count one by one")).toBe(
        "Address 2: write it with a / first, and no space in it.",
      ),
    );
    expect(sent(server)).toEqual([]);

    type("Addresses to count one by one", "");
    press("Count them", asked);
    await waitFor(() => expect(problemOf("First day")).toBe("This day has not begun yet."));

    answer = withStatus(409, refusal("outside_counts_nothing", "No step for it."));
    type("First day", "2026-05-01");
    press("Count them", asked);
    expect(await asked.findByText(/^The program of this site does not read its access log\./)).toBeTruthy();
    await expectNoViolation();
  });

  it("can't be asked of a program that is not there, which is said on the button", async () => {
    installFakeServer(onSite([count()], counting({ standing: "silent" })));
    renderApp(SITE);
    const button = await screen.findByRole("button", { name: "Count some days" });
    expect(isOff(button)).toBe(true);
    fireEvent.focus(button);
    expect((await screen.findByRole("tooltip")).textContent).toContain(
      "has not been heard of for some minutes",
    );
  });

  it("can be given up at once, since nothing changes over there", async () => {
    const server = installFakeServer({
      ...onSite([running], counting(), { atWork: "c2" }),
      "POST /actions/c2/cancel": action({ id: "c2", type: "outside.count", status: "running" }),
    });
    renderApp(SITE);
    press("Stop", await rowOf("The log is being read."));
    await waitFor(() => expect(sent(server).map(({ path }) => path)).toEqual(["/actions/c2/cancel"]));
  });
});

describe("the program that reads it", () => {
  it("is written with one step alone, and tried on the page of the site", async () => {
    const steps = { current: null, prepare: null, deliver: null, back: null, logs: "cat access.log" };
    const written = program({ steps, state: counting({ delivers: false }) });
    const server = installFakeServer({
      ...onSite([], written.state),
      [`GET ${API}/program`]: written,
      [`PUT ${API}/program`]: written,
    });
    renderApp(`${SITE}/program`);
    const there = within(await screen.findByRole("region", { name: "Put it there" }));
    expect(there.queryByRole("button", { name: "Ask which one runs" })).toBeNull();
    expect(there.getByRole("link", { name: "Go to the page of the site" }).getAttribute("href")).toBe(SITE);
    expect(there.getByText(/^To try it, count a day on the page of the site/)).toBeTruthy();
    expect((screen.getByLabelText("Print the access log logs") as HTMLTextAreaElement).value).toBe(
      "cat access.log",
    );
    type("Print the access log logs", "zcat -f access.log*");
    press("Save the program");
    await waitFor(() => expect(sent(server)).toHaveLength(1));
    expect(sent(server)[0]?.body).toMatchObject({ steps: { ...steps, logs: "zcat -f access.log*" } });
    await expectNoViolation();
  });
});
