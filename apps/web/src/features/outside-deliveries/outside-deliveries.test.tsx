// @vitest-environment jsdom
import "../../testing/browser-stubs";
import {
  type ActionEntry,
  actionsTopic,
  MAX_OUTSIDE_DELIVERIES,
  type OutsideDelivery,
  type OutsideDeliveryList,
  type OutsideProgram,
  type OutsideProgramStanding,
  type OutsideSite,
  outsideProgramSetup,
  outsideProgramStanding,
  saveOutsideProgramRequest,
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
  withStatus,
} from "../../testing/appHarness";
import type { VisualState } from "../../ui";
import {
  action,
  answers,
  dialog,
  EARLIER,
  expectNoViolation,
  isOff,
  LAST,
  last,
  open,
  press,
  problemOf,
  refusal,
  site,
  type,
} from "../outside-sites/testing";
import { siteDeliveriesQuery, siteProgramQuery } from "./api";
import { delivery, program, state, stepDone } from "./testing";

afterEach(async () => {
  resetApp();
  await i18n.changeLanguage("en");
});

// Toasts outlive a test: each one that is looked for is about a site that no other test tells of.
const SITE = "/settings/outside-sites/s1";
const PROGRAM = `${SITE}/program`;
const API = "/outside-sites/s1";

/** A site with a page to go by, without which none of its versions can be put online. */
const shop = (more: Partial<OutsideSite> = {}) =>
  site({ expectations: [{ kind: "page", path: "/", status: 200, contains: [], lacks: [] }], ...more });
const onSite = (list: Partial<OutsideDeliveryList> = {}, more: Partial<OutsideSite> = {}): FakeRoute => ({
  [`GET ${API}`]: shop(more),
  [`GET ${API}/deliveries`]: { program: state(), deliveries: [], ...list },
  [`GET ${API}/log-counts`]: { program: state(), counts: [] },
  [`GET ${API}/handovers`]: { handovers: [] },
});
const onProgram = (written: OutsideProgram, more: Partial<OutsideSite> = {}): FakeRoute => ({
  ...onSite({ program: written.state }, more),
  [`GET ${API}/program`]: written,
});
const detail = (more: Partial<ActionEntry>) => ({
  ...action({ type: "outside.deliver", title: "Put 1.4.0 of Shop online", status: "running", ...more }),
  log: "1.3.0 runs there.\n",
  logTruncated: false,
  logSeq: 0,
});
const running = delivery({
  id: "d2",
  version: "1.4.0",
  previous: null,
  status: "running",
  at: LAST,
  endedAt: null,
});

const when = (at: string) => formatDateTime(at, i18n.language);
const versions = async () => within(await screen.findByRole("region", { name: "Versions" }));
const rowOf = async (sentence: string | RegExp) =>
  within((await (await versions()).findByText(sentence)).closest("li") as HTMLElement);
const step = (name: string) => screen.getByLabelText(name) as HTMLTextAreaElement;
const sent = (server: ReturnType<typeof installFakeServer>) =>
  server.calls.filter(({ method }) => method !== "GET");

/** The state that a lamp shows next to its word. */
const lampOf = (word: HTMLElement) => word.closest("[data-state]")?.getAttribute("data-state");
/** The colour in which something is told about a site, once it is over. */
const colourOf = (name: string) =>
  [...document.querySelectorAll("output")]
    .find(({ textContent }) => textContent?.startsWith(name))
    ?.querySelector("svg")?.classList.value;

/** Why a control is off, as somebody who gets to it hears it. */
async function reasonOf(button: HTMLElement): Promise<string | null> {
  expect(isOff(button), button.textContent ?? "").toBe(true);
  fireEvent.focus(button);
  const { textContent } = await screen.findByRole("tooltip");
  fireEvent.blur(button);
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  return textContent;
}

describe("the versions of a site", () => {
  it("says in one line that none is put online from here, and where to set that up", async () => {
    let limit: string | null = null;
    installFakeServer({
      ...onSite(),
      [`GET ${API}/deliveries`]: (_: unknown, url: URL) => {
        limit = url.searchParams.get("limit");
        return { program: null, deliveries: [] };
      },
    });
    renderApp(SITE);
    const section = await versions();
    expect(section.getByText(/^Nothing is asked of the server of this site: neither to put/)).toBeTruthy();
    expect(section.getByRole("link", { name: "Set up its program" }).getAttribute("href")).toBe(PROGRAM);
    for (const role of ["heading", "button", "list"]) {
      expect(section.queryByRole(role), role).toBeNull();
    }
    expect(limit).toBe(String(MAX_OUTSIDE_DELIVERIES));
  });

  it("keeps what was put online once the program is gone, with no way back from it", async () => {
    installFakeServer(onSite({ program: null, deliveries: [delivery({ canGoBack: true })] }));
    renderApp(SITE);
    const row = await rowOf("1.3.0 was put online, in place of 1.2.0.");
    expect(row.getByRole("button", { name: "See the output" })).toBeTruthy();
    expect(row.queryByRole("button", { name: /^Bring/ })).toBeNull();
    expect((await versions()).getByRole("link", { name: "Set up its program" })).toBeTruthy();
  });

  it("says why they can't be shown, and tries again", async () => {
    const server = installFakeServer({
      ...onSite(),
      [`GET ${API}/deliveries`]: withStatus(500, refusal("internal", "Something went wrong.")),
    });
    renderApp(SITE);
    const again = await screen.findByRole("button", { name: "Try again" });
    // The rest of the page does without.
    expect(screen.getByRole("heading", { name: "Shop" })).toBeTruthy();
    server.set(onSite());
    fireEvent.click(again);
    expect((await versions()).getByText("No version was put online from here yet.")).toBeTruthy();
  });

  it("shows which one runs, since when that is known, and which are allowed", async () => {
    installFakeServer(onSite());
    renderApp(SITE);
    const section = await versions();
    expect(section.getByRole("heading", { name: "Versions" })).toBeTruthy();
    expect(lampOf(section.getByText("Ready"))).toBe("running");
    expect(section.getByText("1.3.0")).toBeTruthy();
    expect(section.getByText(`As of ${when(EARLIER)}`)).toBeTruthy();
    expect(section.getByText("1.*")).toBeTruthy();
    expect(section.getByText(when(LAST))).toBeTruthy();
    expect(section.getByRole("link", { name: "Program" }).getAttribute("href")).toBe(PROGRAM);
    expect(isOff(section.getByRole("button", { name: "Put a version online" }))).toBe(false);
    expect(isOff(section.getByRole("button", { name: "Ask which one runs" }))).toBe(false);
  });

  it.each([
    [
      "no_key",
      "stopped",
      "No key yet",
      "The program has no key yet.",
      /^Make its key on the page of the program/,
    ],
    [
      "never_seen",
      "stopped",
      "Not heard of yet",
      "The program was never heard of.",
      /It asks once a minute\.$/,
    ],
    [
      "silent",
      "unknown",
      "Silent",
      "The program has not been heard of for some minutes.",
      /Look at its cron line/,
    ],
    [
      "other_program",
      "degraded",
      "Not the one written here",
      "is not the one that is written here.",
      /Go and fetch it again\.$/,
    ],
    [
      "two_servers",
      "degraded",
      "Two servers ask",
      "Two servers ask with the same key.",
      /Give each its own site/,
    ],
  ] satisfies Array<[OutsideProgramStanding, VisualState, string, string, RegExp]>)(
    "says what to do when its program is %s, and asks nothing of it",
    async (standing, lamp, word, reason, todo) => {
      const nothing = { seenAt: null, version: null, versionAt: null, versions: "*" };
      const server = installFakeServer(onSite({ program: state({ standing, ...nothing }) }));
      renderApp(SITE);
      const section = await versions();
      expect(lampOf(section.getByText(word))).toBe(lamp);
      expect(section.getByText(todo)).toBeTruthy();
      expect(section.getByText("Not known yet")).toBeTruthy();
      expect(section.getByText("Any")).toBeTruthy();
      expect(section.getByText("Never")).toBeTruthy();
      for (const name of ["Put a version online", "Ask which one runs"]) {
        const button = section.getByRole("button", { name });
        expect(await reasonOf(button)).toContain(reason);
        fireEvent.click(button);
      }
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(sent(server)).toEqual([]);
    },
  );

  it.each([
    ["is read", { reading: { actionId: null } }, "This site is being read."],
    ["has its program at work", { atWork: "a9" }, "The program on its server is at work."],
  ] satisfies Array<[string, Partial<OutsideSite>, string]>)(
    "has a site that %s left alone",
    async (_, more, reason) => {
      installFakeServer(onSite({ deliveries: [delivery({ canGoBack: true })] }, more));
      renderApp(SITE);
      const section = await versions();
      for (const name of ["Put a version online", "Ask which one runs", "Bring 1.2.0 back"]) {
        expect(await reasonOf(section.getByRole("button", { name }))).toContain(reason);
      }
    },
  );

  it("asks which one runs, which changes nothing, and says what it is", async () => {
    const server = installFakeServer({
      ...onSite({}, { name: "Blog" }),
      [`POST ${API}/program/version`]: () => {
        server.set(onSite({}, { name: "Blog", atWork: "a7" }));
        return action({ id: "a7", type: "outside.version" });
      },
    });
    const app = renderApp(SITE);
    press("Ask which one runs", await versions());
    expect(await screen.findByText("Program at work")).toBeTruthy();
    expect(sent(server)).toEqual([{ method: "POST", path: `${API}/program/version`, body: undefined }]);

    server.set(onSite({ program: state({ version: "1.3.7", versionAt: LAST }) }, { name: "Blog" }));
    app.emit(actionsTopic, action({ id: "a7", type: "outside.version", status: "succeeded" }));
    expect(await screen.findByText("Blog runs 1.3.7")).toBeTruthy();
    expect(await (await versions()).findByText(`As of ${when(LAST)}`)).toBeTruthy();
  });

  it("has words of its own for each reason why the program can't be asked, in both languages", () => {
    const reasons = outsideProgramStanding.options.filter((standing) => standing !== "ready");
    for (const language of ["en", "fr"]) {
      const say = (problem?: string) =>
        i18n.t("common:apiErrors.outside_program_not_ready", { lng: language, context: problem });
      expect(new Set([say(), ...reasons.map(say)]).size).toBe(reasons.length + 1);
    }
  });

  it("says why nobody could tell which one runs", async () => {
    const silent = refusal("outside_program_not_ready", "Nothing was heard of it.").error;
    let answer: unknown = withStatus(409, { error: { ...silent, params: { problem: "silent" } } });
    installFakeServer({
      ...onSite({}, { name: "Stock" }),
      [`POST ${API}/program/version`]: () => answer,
    });
    const app = renderApp(SITE);
    const section = await versions();
    press("Ask which one runs", section);
    expect(await screen.findByText("Nobody could say which version of Stock runs")).toBeTruthy();
    expect(
      screen.getByText(/^Nothing was heard of the program of this site for some minutes\./),
    ).toBeTruthy();

    answer = action({ id: "a8", type: "outside.version" });
    await waitFor(() =>
      expect(isOff(section.getByRole("button", { name: "Ask which one runs" }))).toBe(false),
    );
    press("Ask which one runs", section);
    await waitFor(() => expect(section.getByRole("button", { name: "Ask which one runs" })).toBeTruthy());
    const error = "Its first step failed, with code 2.";
    await waitFor(() => {
      app.emit(actionsTopic, action({ id: "a8", type: "outside.version", status: "failed", error }));
      expect(screen.getByText(error)).toBeTruthy();
    });
  });
});

describe("putting a version online", () => {
  it("begins with one that the program allows, and says how that ended", async () => {
    const server = installFakeServer({
      ...onSite({}, { name: "Cart" }),
      [`POST ${API}/deliveries`]: () => {
        server.set(onSite({ deliveries: [running] }, { name: "Cart", atWork: "d2" }));
        return action({ id: "d2", type: "outside.deliver" });
      },
      "GET /actions/d2": detail({ id: "d2", phase: "outside-before" }),
    });
    const app = renderApp(SITE);
    press("Put a version online", await versions());
    const asked = await dialog();
    expect(asked.getByText("Put a version of Cart online")).toBeTruthy();
    expect(
      asked.getByText(/The site is read before and after\. .* the version before comes back/),
    ).toBeTruthy();
    expect(asked.getByText("Only versions like 1.* are allowed there.")).toBeTruthy();

    press("Put it online", asked);
    expect(problemOf("Version")).toBe("Enter a version.");
    type("Version", "1.4 beta");
    press("Put it online", asked);
    expect(problemOf("Version")).toMatch(/^Use letters, digits, dots/);
    type("Version", "2.0.0");
    press("Put it online", asked);
    expect(problemOf("Version")).toBe("Only versions like 1.* are allowed there.");
    expect(sent(server)).toEqual([]);

    type("Version", " 1.4.0 ");
    type("Note", "Ticket 12");
    press("Put it online", asked);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const [first] = sent(server);
    expect(first?.path).toBe(`${API}/deliveries`);
    // The spaces around it are for the panel to leave out.
    expect(first?.body).toEqual({ version: " 1.4.0 ", note: "Ticket 12" });
    expect(await rowOf("1.4.0 is being put online.")).toBeTruthy();

    const ended = delivery({ id: "d2", version: "1.4.0", previous: "1.3.0", at: LAST });
    server.set(onSite({ deliveries: [ended] }, { name: "Cart" }));
    app.emit(actionsTopic, action({ id: "d2", type: "outside.deliver", status: "succeeded" }));
    await waitFor(() =>
      expect(screen.getAllByText("1.4.0 was put online, in place of 1.3.0.")).toHaveLength(2),
    );
    expect((await versions()).getByText("Put online")).toBeTruthy();
  });

  it.each([
    ["Depot", "stayed", { status: "delivered" }, "text-ok"],
    ["Forum", "ran there already", { status: "stopped", reason: "same_version" }, "text-off"],
    ["Press", "did not stay", { status: "undone", reason: "worse" }, "text-bad"],
    ["Hotel", "needs a look", { status: "stuck", reason: "no_news" }, "text-bad"],
  ] satisfies Array<[string, string, Partial<OutsideDelivery>, string]>)(
    "tells of %s, whose version %s, in the colour that goes with it",
    async (name, _, ended, colour) => {
      const server = installFakeServer({
        ...onSite({}, { name }),
        [`POST ${API}/deliveries`]: () => {
          const over = delivery({ id: "d2", version: "1.4.0", previous: "1.3.0", ...ended });
          server.set(onSite({ deliveries: [over] }, { name }));
          return action({ id: "d2", type: "outside.deliver" });
        },
      });
      const app = renderApp(SITE);
      press("Put a version online", await versions());
      type("Version", "1.4.0");
      press("Put it online", await dialog());
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      const status = colour === "text-bad" ? "failed" : "succeeded";
      app.emit(actionsTopic, action({ id: "d2", type: "outside.deliver", status }));
      await waitFor(() => expect(colourOf(name)).toContain(colour));
    },
  );

  it("says which part the panel refuses, and shows what has changed since", async () => {
    let answer: unknown = withStatus(
      400,
      refusal("validation_failed", "Some fields need attention.", {
        version: "Only versions like 2.* are put online there",
      }),
    );
    const server = installFakeServer({ ...onSite(), [`POST ${API}/deliveries`]: () => answer });
    renderApp(SITE);
    press("Put a version online", await versions());
    const asked = await dialog();
    server.set(onSite({ program: state({ versions: "2.*" }) }));
    type("Version", "1.4.0");
    press("Put it online", asked);
    await waitFor(() =>
      expect(problemOf("Version")).toBe("The program does not allow this version any more."),
    );
    type("Version", "2.1.0");
    expect(await asked.findByText("Only versions like 2.* are allowed there.")).toBeTruthy();

    answer = withStatus(409, refusal("outside_site_busy", "Shop is being read."));
    press("Put it online", asked);
    expect(
      await asked.findByText(/This site is being read, or the program on its server is at work/),
    ).toBeTruthy();
    expect((screen.getByLabelText("Version") as HTMLInputElement).value).toBe("2.1.0");
  });

  it("warns that nothing would tell whether a site without a page got worse", async () => {
    const server = installFakeServer(onSite({}, { expectations: [{ kind: "closed", path: "/admin" }] }));
    renderApp(SITE);
    press("Put a version online", await versions());
    const asked = await dialog();
    expect(asked.getByText(/No page is expected of this site\. Nothing would tell/)).toBeTruthy();
    expect(asked.getByRole("link", { name: "Say which pages should answer" }).getAttribute("href")).toBe(
      `${SITE}/edit`,
    );
    type("Version", "1.4.0");
    const submit = asked.getByRole("button", { name: "Put it online" });
    expect(await reasonOf(submit)).toContain("No page is expected of this site.");
    fireEvent.click(submit);
    expect(sent(server)).toEqual([]);
  });

  it("asks for nothing when it is left", async () => {
    const server = installFakeServer(onSite());
    renderApp(SITE);
    press("Put a version online", await versions());
    type("Version", "1.4.0");
    press("Cancel", await dialog());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent(server)).toEqual([]);
    press("Put a version online", await versions());
    await dialog();
    expect((screen.getByLabelText("Version") as HTMLInputElement).value).toBe("");
  });
});

describe("what was put online", () => {
  it("shows the step that a delivery is at, and has it stopped", async () => {
    const server = installFakeServer({
      ...onSite({ deliveries: [running] }, { atWork: "d2" }),
      "GET /actions/d2": detail({ id: "d2", phase: "outside-before" }),
      "POST /actions/d2/cancel": action({ id: "d2", type: "outside.deliver", status: "running" }),
    });
    const app = renderApp(SITE);
    const row = await rowOf("1.4.0 is being put online.");
    expect(lampOf(row.getByText("Being put online"))).toBe("progress");
    expect(await row.findByText("Reading the site as it is")).toBeTruthy();

    server.set({ "GET /actions/d2": detail({ id: "d2", phase: "outside-deliver" }) });
    app.emit(actionsTopic, action({ id: "d2", type: "outside.deliver", status: "running" }));
    expect(await row.findByText("Putting the version there")).toBeTruthy();

    press("Stop", row);
    const asked = await dialog();
    expect(asked.getByText("Stop putting 1.4.0 online?")).toBeTruthy();
    expect(
      asked.getByText(
        /what was begun before it goes to its end\. After that, the version before is brought back\./,
      ),
    ).toBeTruthy();
    press("Stop", asked);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent(server)).toEqual([{ method: "POST", path: "/actions/d2/cancel", body: undefined }]);
    // It is asked for once: what is being put there has to be over before anything shows.
    const stop = row.getByRole("button", { name: /Stop/ });
    fireEvent.click(stop);
    expect(screen.queryByRole("dialog")).toBeNull();

    const undoing = {
      ...running,
      previous: "1.3.0",
      reason: "cancelled" as const,
      steps: [stepDone("back")],
    };
    server.set(onSite({ deliveries: [undoing] }, { atWork: "d2" }));
    app.emit(actionsTopic, action({ id: "d2", type: "outside.deliver", status: "running" }));
    await waitFor(() => expect(isOff(row.getByRole("button", { name: "Stop" }))).toBe(true));
    expect(await reasonOf(row.getByRole("button", { name: "Stop" }))).toContain(
      "The version before is on its way back, which can't be stopped.",
    );
  });

  it("says that it is too late to stop one", async () => {
    installFakeServer({
      ...onSite({ deliveries: [running] }, { atWork: "d2" }),
      "GET /actions/d2": detail({ id: "d2" }),
      "POST /actions/d2/cancel": withStatus(409, refusal("action_past_cancelling", "Too late.")),
    });
    renderApp(SITE);
    press("Stop", await rowOf("1.4.0 is being put online."));
    const asked = await dialog();
    press("Stop", asked);
    expect(await asked.findByText("It is too late to stop this: what it does is done.")).toBeTruthy();
  });

  it("tells how each one ended, and what it had cost", async () => {
    installFakeServer(
      onSite({
        deliveries: [
          delivery({
            id: "d5",
            version: "1.5.0",
            previous: "1.4.0",
            status: "stuck",
            reason: "worse",
            trouble: "still_worse",
            params: { back: "1.4.0" },
            worse: [open],
          }),
          delivery({
            id: "d4",
            version: "1.4.1",
            previous: "1.4.0",
            status: "undone",
            reason: "worse",
            worse: [
              open,
              { ...answers, state: "broken", seen: "other_status", params: { path: "/", status: 500 } },
            ],
            note: "Ticket 12",
          }),
          delivery({ id: "d3", version: "1.4.0", status: "stopped", reason: "cancelled", previous: null }),
          delivery({ id: "d2", kind: "back", version: "1.2.0", previous: "1.3.0" }),
          delivery({ id: "d1" }),
        ],
      }),
    );
    renderApp(SITE);
    const stuck = await rowOf(
      /^1\.5\.0: something that was as expected no longer was\. .*Look at the site now\.$/,
    );
    expect(lampOf(stuck.getByText("Needs a look"))).toBe("failed");
    expect(stuck.getByText("No longer as it was")).toBeTruthy();
    expect(stuck.getAllByRole("listitem")).toHaveLength(1);

    const undone = await rowOf(/^1\.4\.1 did not stay: 2 things .* 1\.4\.0 is back\.$/);
    expect(lampOf(undone.getByText("Did not stay"))).toBe("failed");
    expect(undone.getByText("What it had cost")).toBeTruthy();
    const costs = undone.getAllByRole("listitem").map(({ textContent }) => textContent);
    expect(costs).toHaveLength(2);
    expect(costs[0]).toContain("/admin");
    expect(undone.getByText(`ada@example.com, on ${when(EARLIER)} · Ticket 12`)).toBeTruthy();

    const stopped = await rowOf("Nothing was changed: somebody stopped it.");
    expect(lampOf(stopped.getByText("Nothing changed"))).toBe("stopped");
    expect(stopped.queryByRole("list")).toBeNull();

    const back = await rowOf("1.2.0 was brought back, in place of 1.3.0.");
    expect(lampOf(back.getByText("Brought back"))).toBe("running");
    const delivered = await rowOf("1.3.0 was put online, in place of 1.2.0.");
    expect(lampOf(delivered.getByText("Put online"))).toBe("running");
  });

  it("shows the last five, the one there is a way back from, and the others on demand", async () => {
    const all = Array.from({ length: 9 }, (_, index) =>
      delivery({ id: `d${index}`, version: `1.${9 - index}.0`, previous: "1.0.0", canGoBack: index === 7 }),
    );
    installFakeServer(onSite({ deliveries: all }));
    renderApp(SITE);
    const list = within(await screen.findByRole("list", { name: "What was put online" }));
    const shown = () =>
      list.getAllByRole("listitem").map(({ textContent }) => /1\.\d\.0/.exec(textContent ?? "")?.[0]);
    expect(shown()).toEqual(["1.9.0", "1.8.0", "1.7.0", "1.6.0", "1.5.0", "1.2.0"]);
    expect(list.getAllByRole("button", { name: "Bring 1.0.0 back" })).toHaveLength(1);
    press("Show 3 more");
    expect(shown()).toHaveLength(9);
    expect(screen.queryByRole("button", { name: /^Show/ })).toBeNull();
  });

  it("opens what the steps of one said", async () => {
    installFakeServer({
      ...onSite({ deliveries: [delivery()] }),
      "GET /actions/d1": detail({ id: "d1", status: "succeeded", title: "Put 1.3.0 of Shop online" }),
    });
    renderApp(SITE);
    press("See the output", await rowOf("1.3.0 was put online, in place of 1.2.0."));
    const log = await dialog();
    expect(log.getByText("Version of a site elsewhere put online")).toBeTruthy();
  });

  it("brings the version before back, once somebody has read what that can cost", async () => {
    const back = delivery({ ...running, id: "d3", kind: "back", version: "1.2.0", previous: "1.3.0" });
    const server = installFakeServer({
      ...onSite({ deliveries: [delivery({ canGoBack: true })] }, { name: "Wiki" }),
      [`POST ${API}/deliveries/d1/back`]: () => {
        server.set(onSite({ deliveries: [back, delivery()] }, { name: "Wiki", atWork: "d3" }));
        return action({ id: "d3", type: "outside.deliver" });
      },
      "GET /actions/d3": detail({ id: "d3", phase: "outside-back" }),
    });
    const app = renderApp(SITE);
    press("Bring 1.2.0 back", await rowOf("1.3.0 was put online, in place of 1.2.0."));
    const asked = await dialog();
    expect(asked.getByText("Bring 1.2.0 back?")).toBeTruthy();
    expect(
      asked.getByText(
        "This brings Wiki back from 1.3.0 to 1.2.0. If going back restores data, what the site was given since is lost.",
      ),
    ).toBeTruthy();
    expect(sent(server)).toEqual([]);
    press("Bring 1.2.0 back", asked);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent(server).map(({ path }) => path)).toEqual([`${API}/deliveries/d1/back`]);
    const row = await rowOf("1.2.0 is being brought back.");
    expect(row.getByText("Being brought back")).toBeTruthy();
    expect(await row.findByText("Bringing the version before back")).toBeTruthy();
    press("Stop", row);
    expect(screen.getByText("Stop bringing 1.2.0 back?")).toBeTruthy();
    press("Cancel", await dialog());

    server.set(
      onSite({
        deliveries: [{ ...back, status: "stopped", reason: "moved_on", params: { found: "1.3.5" } }],
      }),
    );
    const error = "Nothing was changed.";
    app.emit(actionsTopic, action({ id: "d3", type: "outside.deliver", status: "failed", error }));
    // Told in full, and not as its Action does.
    await waitFor(() =>
      expect(screen.getAllByText(/^Nothing was changed: 1\.3\.5 runs there now/)).toHaveLength(2),
    );
    expect(screen.queryByText(error)).toBeNull();
  });

  it.each([
    ["outside_no_way_back", "There is only a way back from the last version that was put online."],
    ["outside_nothing_saved", /^Going back needs what was saved before that version, and nothing was\./],
    ["outside_nothing_to_go_by", /^No page that was as expected before that version is still expected/],
  ])("says why there is no way back any more, as for %s", async (code, words) => {
    installFakeServer({
      ...onSite({ deliveries: [delivery({ canGoBack: true })] }),
      [`POST ${API}/deliveries/d1/back`]: withStatus(409, refusal(code, "Not this one.")),
    });
    renderApp(SITE);
    press("Bring 1.2.0 back", await rowOf("1.3.0 was put online, in place of 1.2.0."));
    const asked = await dialog();
    press("Bring 1.2.0 back", asked);
    expect(await asked.findByText(words)).toBeTruthy();
  });

  it("is read again often while something goes on, and seldom otherwise", () => {
    const pace = (query: { refetchInterval?: unknown }, data: unknown) =>
      (query.refetchInterval as (query: unknown) => number)({ state: { data } });
    const list = (deliveries: OutsideDeliveryList["deliveries"]) => ({ program: state(), deliveries });
    expect(pace(siteDeliveriesQuery("s1", false), undefined)).toBe(30_000);
    expect(pace(siteDeliveriesQuery("s1", false), list([delivery()]))).toBe(30_000);
    expect(pace(siteDeliveriesQuery("s1", false), list([running]))).toBe(3_000);
    expect(pace(siteDeliveriesQuery("s1", true), list([delivery()]))).toBe(3_000);

    const seen = (more: Partial<OutsideProgram>) => pace(siteProgramQuery("s1", false), program(more));
    expect(pace(siteProgramQuery("s1", false), null)).toBe(30_000);
    expect(seen({})).toBe(30_000);
    expect(seen({ key: null, state: state({ standing: "no_key" }) })).toBe(30_000);
    expect(seen({ state: state({ standing: "never_seen" }) })).toBe(3_000);
    expect(pace(siteProgramQuery("s1", true), program())).toBe(3_000);
  });
});

describe("the program of a site", () => {
  const blank = {
    [`GET ${API}`]: shop(),
    [`GET ${API}/program`]: withStatus(404, refusal("not_found", "None.")),
  };

  it("is written for the first time in a form that is blank, and not in place of an error", async () => {
    const server = installFakeServer({
      ...blank,
      [`GET ${API}`]: shop({ name: "Press" }),
      [`PUT ${API}/program`]: (body: unknown) => {
        const { steps, ...rest } = saveOutsideProgramRequest.parse(body);
        const saved = program({ steps, ...rest, key: null, state: state({ standing: "no_key", ...rest }) });
        server.set({ [`GET ${API}/program`]: saved });
        return saved;
      },
    });
    renderApp(PROGRAM);
    expect(await screen.findByRole("heading", { name: "Program of Press" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    for (const name of ["Put it there", "The program", "Remove the program"]) {
      expect(screen.queryByRole("region", { name }), name).toBeNull();
    }
    expect((screen.getByLabelText("Versions allowed") as HTMLInputElement).value).toBe("*");
    expect((screen.getByLabelText("Minutes for a step") as HTMLInputElement).value).toBe("15");
    expect((screen.getByLabelText("Minutes to be as before") as HTMLInputElement).value).toBe("5");

    press("Save the program");
    await waitFor(() => expect(problemOf("Which version runs current")).toBe("Say what this step does."));
    expect(problemOf("Put the version there deliver")).toBe("Say what this step does.");
    expect(problemOf("Before anything is changed prepare")).toBeUndefined();
    type("Bring the one before back back", './restore "$SAVED"');
    press("Save the program");
    await waitFor(() =>
      expect(problemOf("Bring the one before back back")).toMatch(/^\$SAVED is the last line of/),
    );
    type("Minutes for a step", "");
    press("Save the program");
    await waitFor(() => expect(problemOf("Minutes for a step")).toBe("Enter a whole number from 1 to 60."));
    expect(sent(server)).toEqual([]);

    type("Which version runs current", "cat current/VERSION");
    type("Before anything is changed prepare", "./backup");
    type("Put the version there deliver", './deploy "$VERSION"');
    type("Versions allowed", "prod-1.*");
    type("Minutes for a step", "20");
    press("Save the program");
    expect(await screen.findByText("The program of Press is written")).toBeTruthy();
    expect(sent(server)[0]?.body).toEqual({
      steps: {
        current: "cat current/VERSION",
        prepare: "./backup",
        deliver: './deploy "$VERSION"',
        back: './restore "$SAVED"',
        logs: null,
      },
      versions: "prod-1.*",
      stepMinutes: 20,
      settleMinutes: 5,
    });
    expect(await screen.findByRole("region", { name: "Put it there" })).toBeTruthy();
    expect(step("Which version runs current").value).toBe("cat current/VERSION");
    // The first one there is has not taken the place of anything.
    expect(screen.queryByText(/has to be replaced/)).toBeNull();
  });

  it("has to be put there again once it is changed", async () => {
    const server = installFakeServer({
      ...onProgram(program(), { name: "Forum" }),
      [`PUT ${API}/program`]: (body: unknown) => {
        const { steps, versions } = saveOutsideProgramRequest.parse(body);
        const saved = program({ steps, versions, state: state({ standing: "other_program" }) });
        server.set({ [`GET ${API}/program`]: saved });
        return saved;
      },
    });
    renderApp(PROGRAM);
    expect(await screen.findByRole("heading", { name: "Program of Forum" })).toBeTruthy();
    expect(step("Before anything is changed prepare").value).toBe("./backup");
    expect((screen.getByLabelText("Minutes to be as before") as HTMLInputElement).value).toBe("3");
    expect(screen.queryByText("The program there is not the one that is written here")).toBeNull();

    type("Before anything is changed prepare", "");
    type("Bring the one before back back", "");
    press("Save the program");
    const there = within(await screen.findByRole("region", { name: "Put it there" }));
    expect(await there.findByText("The program there is not the one that is written here")).toBeTruthy();
    expect(
      there.getByText(
        /run the first and the third command of step 2 there again, and both of step 3\. Its key stays\./,
      ),
    ).toBeTruthy();
    expect(there.getByText("Not the one written here")).toBeTruthy();
    expect(
      await screen.findByText("The one on its server has to be replaced: “Put it there” says how."),
    ).toBeTruthy();
    expect(sent(server)[0]?.body).toMatchObject({ steps: { prepare: null, back: null } });
  });

  it("says which part of it the panel refuses", async () => {
    let answer: unknown = withStatus(
      400,
      refusal("validation_failed", "Some fields need attention.", {
        "steps.back": "$SAVED is what `prepare` says last, and there is no such step",
        versions: "Write it like a version, with * for anything",
      }),
    );
    installFakeServer({ ...onProgram(program()), [`PUT ${API}/program`]: () => answer });
    renderApp(PROGRAM);
    await screen.findByRole("heading", { name: "Program of Shop" });
    press("Save the program");
    await waitFor(() =>
      expect(problemOf("Bring the one before back back")).toMatch(/^\$SAVED is the last line/),
    );
    expect(problemOf("Versions allowed")).toMatch(/^Write it like a version/);

    answer = withStatus(409, refusal("no_panel_address", "Give the panel an address first."));
    type("Bring the one before back back", "./undo");
    type("Versions allowed", "1.*");
    press("Save the program");
    expect(await screen.findByText(/^Give the panel an address first, in the general settings/)).toBeTruthy();
    expect(step("Bring the one before back back").value).toBe("./undo");
  });

  it("can't be written for a site that isn't there", async () => {
    installFakeServer({});
    renderApp(PROGRAM);
    expect(await screen.findByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save the program" })).toBeNull();
  });

  it("says why it can't be shown, rather than offer to write another one", async () => {
    const server = installFakeServer({
      ...onProgram(program()),
      [`GET ${API}/program`]: withStatus(500, refusal("internal", "Something went wrong.")),
    });
    renderApp(PROGRAM);
    const again = await screen.findByRole("button", { name: "Try again" });
    expect(screen.queryByRole("button", { name: "Save the program" })).toBeNull();
    server.set(onProgram(program()));
    fireEvent.click(again);
    expect(await screen.findByRole("button", { name: "Save the program" })).toBeTruthy();
    expect(step("Which version runs current").value).toBe("cat current/VERSION");
  });

  it("shows nothing to fill in while it loads", async () => {
    let answer: (written: unknown) => void = () => {};
    installFakeServer({
      ...onProgram(program()),
      [`GET ${API}/program`]: () => new Promise((resolve) => (answer = resolve)),
    });
    renderApp(PROGRAM);
    await waitFor(() => expect(answer).not.toBe(undefined));
    expect(screen.queryByRole("button", { name: "Save the program" })).toBeNull();
    await waitFor(() => {
      answer(program());
      expect(screen.getByRole("button", { name: "Save the program" })).toBeTruthy();
    });
  });

  it("goes there in four steps, each command copied whole", async () => {
    const written = program();
    installFakeServer(onProgram(written));
    renderApp(PROGRAM);
    const there = within(await screen.findByRole("region", { name: "Put it there" }));
    const { folder, key, fetch, read, put, cron } = outsideProgramSetup(written);
    const steps = there.getAllByRole("listitem");
    expect(steps).toHaveLength(4);
    expect(steps[0]?.textContent).toContain(`Made on ${when(EARLIER)} by ada@example.com.`);
    const codes = (index: number) =>
      [...(steps[index] as HTMLElement).querySelectorAll("code")].map(({ textContent }) => textContent);
    expect(codes(1)).toEqual([folder, key, fetch]);
    expect(steps[1]?.textContent).toMatch(
      /The second one waits for the key file: paste it, then press Ctrl-D/,
    );
    // What runs there already is only replaced once the new one was read.
    expect(codes(2)).toEqual([read, put]);
    expect(codes(3)).toEqual([cron]);
    expect(steps[3]?.textContent).toContain("crontab -e");
    for (const command of [folder, key, fetch, read, put, cron]) {
      expect(there.getByRole("button", { name: `Copy ${command}` })).toBeTruthy();
    }

    const text = within(screen.getByRole("region", { name: "The program" }));
    expect(text.getByText(/puts its new versions online, for Opsifier\./).textContent).toBe(written.text);
    expect(text.getByRole("button", { name: "Copy the program" })).toBeTruthy();
    expect(text.getByText(written.digest)).toBeTruthy();
  });

  it("shows its key once, with the commands that wait for it, and keeps it nowhere", async () => {
    const SECRET = `ops_site_${"5".repeat(48)}`;
    const file = `# Opsifier knows the program of Shop by this. Keep it to yourself.\nheader = "Authorization: Bearer ${SECRET}"\n`;
    const none = program({ key: null, state: state({ standing: "no_key", seenAt: null }) });
    const server = installFakeServer({
      ...onProgram(none),
      [`POST ${API}/program/key`]: () => {
        server.set(onProgram(program({ state: state({ standing: "never_seen", seenAt: null }) })));
        return { text: file };
      },
    });
    const app = renderApp(PROGRAM);
    const there = within(await screen.findByRole("region", { name: "Put it there" }));
    expect(there.getByText("No key yet")).toBeTruthy();
    press("Make the key", there);
    const shown = await dialog();
    expect(shown.getByText("Key of Shop")).toBeTruthy();
    expect(shown.getByText(/It is shown once, and the panel does not keep it\./)).toBeTruthy();
    expect(shown.getByText(/ops_site_/).textContent).toBe(file);
    expect(shown.getByRole("button", { name: "Copy the key file" })).toBeTruthy();
    const { folder, key } = outsideProgramSetup(none);
    for (const command of [folder, key]) {
      expect(shown.getByRole("button", { name: `Copy ${command}` })).toBeTruthy();
    }
    // There was none before it.
    expect(shown.queryByText("The key before it is worth nothing any more.")).toBeNull();
    const kept = () =>
      JSON.stringify([
        app.queryClient
          .getQueryCache()
          .getAll()
          .map(({ state }) => state),
        app.queryClient
          .getMutationCache()
          .getAll()
          .map(({ state }) => state),
        { ...localStorage, ...sessionStorage },
      ]);
    expect(kept()).not.toContain(SECRET);

    press("Done", shown);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(kept()).not.toContain(SECRET);
    expect(await there.findByText("Not heard of yet")).toBeTruthy();
    expect(there.getByRole("button", { name: "Make another key" })).toBeTruthy();
    expect(sent(server)).toHaveLength(1);
  });

  it("makes another key only for who has read that the one before it is lost", async () => {
    let answer: unknown = withStatus(409, refusal("outside_site_busy", "At work."));
    const server = installFakeServer({ ...onProgram(program()), [`POST ${API}/program/key`]: () => answer });
    renderApp(PROGRAM);
    const there = within(await screen.findByRole("region", { name: "Put it there" }));
    press("Make another key", there);
    const asked = await dialog();
    expect(asked.getByText(/^The key that is there now is worth nothing any more\./)).toBeTruthy();
    expect(sent(server)).toEqual([]);
    press("Make another key", asked);
    expect(await asked.findByText(/the program on its server is at work\. Try again/)).toBeTruthy();

    answer = { text: "# A key.\n" };
    press("Make another key", asked);
    expect(await screen.findByText("Key of Shop")).toBeTruthy();
    expect((await dialog()).getByText("The key before it is worth nothing any more.")).toBeTruthy();
    expect(sent(server)).toHaveLength(2);
  });

  it("says why no key could be made", async () => {
    installFakeServer({
      ...onProgram(program({ key: null, state: state({ standing: "no_key" }) }), { name: "Atlas" }),
      [`POST ${API}/program/key`]: withStatus(409, refusal("outside_site_busy", "At work.")),
    });
    renderApp(PROGRAM);
    press("Make the key", within(await screen.findByRole("region", { name: "Put it there" })));
    expect(await screen.findByText("Atlas")).toBeTruthy();
    expect(screen.getByText(/the program on its server is at work\. Try again/)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows by itself that it is there, and is tried by asking which version runs", async () => {
    const waiting = program({ state: state({ standing: "never_seen", seenAt: null }) });
    const server = installFakeServer({
      ...onProgram(waiting, { name: "Radio" }),
      [`POST ${API}/program/version`]: action({ id: "a6", type: "outside.version" }),
    });
    const app = renderApp(PROGRAM);
    const there = within(await screen.findByRole("region", { name: "Put it there" }));
    expect(there.getByText("Not heard of yet")).toBeTruthy();
    expect(there.getByText(/^This changes by itself, within a minute or so/)).toBeTruthy();
    expect(await reasonOf(there.getByRole("button", { name: "Ask which one runs" }))).toContain(
      "The program was never heard of.",
    );

    server.set(onProgram(program(), { name: "Radio" }));
    expect(await there.findByText("Ready", undefined, { timeout: 5_000 })).toBeTruthy();
    expect(there.getByText("To try it, ask which version runs: that changes nothing.")).toBeTruthy();
    press("Ask which one runs", there);
    await waitFor(() => expect(sent(server)).toHaveLength(1));
    await waitFor(() => {
      app.emit(actionsTopic, action({ id: "a6", type: "outside.version", status: "succeeded" }));
      expect(screen.getByText("Radio runs 1.3.0")).toBeTruthy();
    });
  }, 10_000);

  it("says what is wrong with one that is there", async () => {
    installFakeServer(onProgram(program({ state: state({ standing: "two_servers" }) })));
    renderApp(PROGRAM);
    const there = within(await screen.findByRole("region", { name: "Put it there" }));
    expect(there.getByText("Two servers ask")).toBeTruthy();
    expect(there.getByText(/Give each its own site and its own key\.$/)).toBeTruthy();
  });

  it("is removed once somebody has read what is left to do there", async () => {
    let answer: unknown = withStatus(409, refusal("outside_site_busy", "At work."));
    const server = installFakeServer({
      ...onProgram(program(), { name: "Studio" }),
      [`DELETE ${API}/program`]: () => answer,
    });
    const app = renderApp(PROGRAM);
    press("Remove the program", within(await screen.findByRole("region", { name: "Remove the program" })));
    const asked = await dialog();
    expect(asked.getByText("Remove the program of Studio?")).toBeTruthy();
    expect(
      asked.getByText(
        /worth nothing any more\. .* take away its cron line and the program, in ~\/\.opsifier\/www\.shop\.example\.$/,
      ),
    ).toBeTruthy();
    expect(sent(server)).toEqual([]);
    press("Remove the program", asked);
    expect(await asked.findByText(/the program on its server is at work\. Try again/)).toBeTruthy();

    answer = new Response(null, { status: 204 });
    server.set(onSite({ program: null }, { name: "Studio" }));
    press("Remove the program", asked);
    await expectLocation(app, SITE);
    expect(await screen.findByText("The program of Studio is removed")).toBeTruthy();
    expect(await (await versions()).findByRole("link", { name: "Set up its program" })).toBeTruthy();
  });

  it("is left as it is while it is at work", async () => {
    installFakeServer(onProgram(program(), { atWork: "d2" }));
    renderApp(PROGRAM);
    await screen.findByRole("heading", { name: "Program of Shop" });
    for (const name of ["Save the program", "Make another key", "Ask which one runs", "Remove the program"]) {
      expect(await reasonOf(screen.getByRole("button", { name }))).toContain(
        "The program on its server is at work.",
      );
    }
  });

  it("can be written while its site is read", async () => {
    installFakeServer(onProgram(program(), { reading: { actionId: null } }));
    renderApp(PROGRAM);
    await screen.findByRole("heading", { name: "Program of Shop" });
    for (const name of ["Save the program", "Make another key", "Remove the program"]) {
      expect(isOff(screen.getByRole("button", { name })), name).toBe(false);
    }
  });
});

describe("the versions, for everybody", () => {
  const deliveries = [
    { ...running, worse: [open] },
    delivery({
      id: "d1",
      status: "undone",
      reason: "deliver_failed",
      params: { exitCode: 3 },
      worse: [open],
    }),
  ];

  it("breaks no accessibility rule", async () => {
    installFakeServer({
      ...onSite({ deliveries, program: state({ standing: "silent" }) }, { last: last() }),
      [`GET ${API}/readings`]: { readings: [], next: null },
      "GET /actions/d2": detail({ id: "d2", phase: "outside-after" }),
    });
    renderApp(SITE);
    await rowOf("1.4.0 is being put online.");
    await expectNoViolation();
    resetApp();

    installFakeServer(onSite());
    renderApp(SITE);
    press("Put a version online", await versions());
    press("Put it online", await dialog());
    await expectNoViolation();
    resetApp();

    installFakeServer({
      ...onProgram(program({ state: state({ standing: "other_program" }) })),
      [`POST ${API}/program/key`]: { text: "# A key.\n" },
    });
    renderApp(PROGRAM);
    await screen.findByRole("region", { name: "The program" });
    await expectNoViolation();
    press("Make another key");
    press("Make another key", await dialog());
    await screen.findByText("Key of Shop");
    await expectNoViolation();
  }, 20_000);

  it("speaks French", async () => {
    await i18n.changeLanguage("fr");
    installFakeServer({
      ...onSite({ deliveries }, { name: "Boutique" }),
      "GET /actions/d2": detail({ id: "d2", phase: "outside-after" }),
    });
    renderApp(SITE);
    const section = await versions();
    expect(section.getByText("1.4.0 est en cours de mise en ligne.")).toBeTruthy();
    expect(await section.findByText("Nouvelle lecture du site")).toBeTruthy();
    expect(section.getByText("Pas encore comme avant")).toBeTruthy();
    expect(
      section.getByText(
        "1.3.0 n'est pas restée : la mise en place a échoué, avec le code 3. 1.2.0 est revenue.",
      ),
    ).toBeTruthy();
    press("Mettre une version en ligne", section);
    expect((await dialog()).getByText("Mettre une version de Boutique en ligne")).toBeTruthy();
    resetApp();

    installFakeServer(onProgram(program({ state: state({ standing: "silent" }) }), { name: "Boutique" }));
    renderApp(PROGRAM);
    expect(await screen.findByRole("heading", { name: "Programme de Boutique" })).toBeTruthy();
    expect(screen.getByLabelText("Ramener celle d'avant back")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Le poser" }).textContent).toContain("Regardez sa ligne cron");
  });
});
