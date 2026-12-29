// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type { Attacker, AttackWatch } from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { i18n } from "../../i18n";
import { installFakeServer, renderApp, resetApp, withStatus } from "../../testing/appHarness";
import { managedNode } from "../../testing/nodes";
import { chooseNode } from "../nodes/chosen";

afterEach(async () => {
  resetApp();
  await i18n.changeLanguage("en");
});

const PAGE = "/settings/server/attacks";
const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();

const OFF: AttackWatch = {
  state: "off",
  problem: null,
  engineVersion: "1.8.3",
  since: null,
  lastVisitAt: null,
  addressesCanBeForged: false,
  days: 7,
  attacks: 0,
  addresses: 0,
  knownAddresses: 0,
  timeline: [],
  attackers: [],
};

const ATTACKER: Attacker = {
  address: "203.0.113.7",
  country: "NL",
  network: "Example Hosting",
  known: null,
  attacks: 3,
  kinds: ["secrets", "known_hole"],
  rules: ["crowdsecurity/http-sensitive-files", "crowdsecurity/CVE-2017-9841"],
  targets: ["shop/web", "panel"],
  paths: ["/.env", "/vendor/phpunit"],
  firstAt: ago(5),
  lastAt: ago(2),
};

const ON: AttackWatch = {
  ...OFF,
  state: "watching",
  since: ago(48),
  lastVisitAt: ago(0),
  attacks: 4,
  addresses: 2,
  knownAddresses: 1,
  timeline: [0, 0, 0, 0, 0, 1, 3].map((attacks, index) => ({ at: ago((7 - index) * 24), attacks })),
  attackers: [
    { ...ATTACKER, address: "198.51.100.4", known: "signed_in", attacks: 1, targets: [], country: null },
    ATTACKER,
  ],
};

const ACTION = {
  id: "a",
  type: "server.attack-watch",
  title: "Watch for attacks",
  status: "queued",
  projectName: null,
  serviceName: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  startedAt: null,
  finishedAt: null,
  error: null,
  hasLog: false,
  actorEmail: null,
};

const show = (watch: AttackWatch) => {
  const server = installFakeServer({ "GET /attack-watch": () => watch });
  renderApp(PAGE);
  return server;
};

const rowOf = async (address: string) =>
  within((await screen.findByText(address)).closest("li") as HTMLElement);

describe("the attacks page", () => {
  it("says what it takes before it is turned on, then that it is starting", async () => {
    const server = installFakeServer({
      "GET /attack-watch": () => OFF,
      "PUT /attack-watch": () => withStatus(202, ACTION),
    });
    renderApp(PAGE);
    expect(await screen.findByText("Attacks are not watched for")).toBeTruthy();
    expect(screen.getByText(/tells nobody what it sees/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop watching" })).toBeNull();

    server.set({ "GET /attack-watch": () => ({ ...OFF, state: "starting" }) });
    fireEvent.click(screen.getByRole("button", { name: "Watch for attacks" }));
    expect(await screen.findByText(/^CrowdSec and its rules are being fetched/)).toBeTruthy();
    expect(server.calls.find(({ method }) => method === "PUT")?.body).toEqual({ enabled: true });
    expect(screen.queryByText("No attack seen")).toBeNull();
  });

  it("says when an address can be somebody else's, and where to put an end to that", async () => {
    show({ ...ON, addressesCanBeForged: true });
    expect(await screen.findByText(/^An address in this list may be somebody else's/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Restart it from General" }).getAttribute("href")).toBe(
      "/settings/server/general",
    );
    expect(screen.getByText("203.0.113.7")).toBeTruthy();
  });

  it("says nothing of it once the proxy has been restarted", async () => {
    show(ON);
    expect(await screen.findByText("203.0.113.7")).toBeTruthy();
    expect(screen.queryByText(/somebody else's/)).toBeNull();
  });

  it("says why it could not be asked for", async () => {
    installFakeServer({
      "GET /attack-watch": () => OFF,
      "PUT /attack-watch": () =>
        withStatus(409, { error: { code: "attack_watch_busy", message: "In other words." } }),
    });
    renderApp(PAGE);
    fireEvent.click(await screen.findByRole("button", { name: "Watch for attacks" }));
    expect(await screen.findByText("Attacks could not be watched for")).toBeTruthy();
    expect(screen.getByText(/^This is already being changed\./)).toBeTruthy();
  });

  it("lists who would have been blocked, and says that nobody was", async () => {
    show(ON);
    expect(
      await screen.findByText(/^Nothing is blocked · last visit read .* · CrowdSec 1\.8\.3$/),
    ).toBeTruthy();
    const list = within(screen.getByRole("list", { name: "Addresses" }));
    expect(list.getAllByRole("listitem")).toHaveLength(2);

    const row = await rowOf("203.0.113.7");
    expect(row.getByText("Netherlands · Example Hosting")).toBeTruthy();
    expect(row.getByText("Looks for secret files · Tries a known hole")).toBeTruthy();
    expect(row.getByText("shop/web, the panel")).toBeTruthy();
    expect(row.getByText("3 attacks")).toBeTruthy();

    const opener = row.getByRole("button");
    expect(opener.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(opener);
    expect(opener.getAttribute("aria-expanded")).toBe("true");
    expect(row.getByText("/.env")).toBeTruthy();
    expect(row.getByText("crowdsecurity/CVE-2017-9841")).toBeTruthy();
  });

  it("tells why a known address is one", async () => {
    show(ON);
    const row = await rowOf("198.51.100.4");
    expect(row.getByText("Signed in to the panel")).toBeTruthy();
    expect(row.getByText("No site of this server")).toBeTruthy();
    fireEvent.click(row.getByRole("button"));
    expect(row.getByText(/Blocking it would have kept that person out\.$/)).toBeTruthy();
  });

  it("asks again for another period", async () => {
    const asked: Array<string | null> = [];
    installFakeServer({
      "GET /attack-watch": (_body: unknown, url: URL) => {
        asked.push(url.searchParams.get("days"));
        return ON;
      },
    });
    renderApp(PAGE);
    await screen.findByText("203.0.113.7");
    fireEvent.click(screen.getByRole("button", { name: "24 hours" }));
    await waitFor(() => expect(asked).toEqual(["7", "1"]));
  });

  it("says that nothing was seen, and that the list is cut", async () => {
    const server = show({ ...ON, attacks: 0, addresses: 0, knownAddresses: 0, attackers: [] });
    expect(await screen.findByText("No attack seen")).toBeTruthy();
    server.set({ "GET /attack-watch": () => ({ ...ON, addresses: 340 }) });
    fireEvent.click(screen.getByRole("button", { name: "30 days" }));
    expect(await screen.findByText("The 2 addresses that matter most, out of 340.")).toBeTruthy();
  });

  it.each([
    ["no_download", null, "CrowdSec could not be fetched"],
    ["no_visits", "no such container", "The visits can't be read"],
    ["failed", "database is locked", "CrowdSec doesn't answer"],
  ] as const)("explains %s", async (code, detail, title) => {
    show({ ...ON, state: "failed", problem: { code, detail } });
    const alert = within(await screen.findByRole("alert"));
    expect(alert.getByText(title)).toBeTruthy();
    if (detail !== null) {
      expect(alert.getByText(detail)).toBeTruthy();
    }
    // What was seen before stays there to be read.
    expect(screen.getByText("203.0.113.7")).toBeTruthy();
  });

  it("asks before it is turned off, since what was seen goes with it", async () => {
    const server = show(ON);
    server.set({ "PUT /attack-watch": () => withStatus(202, ACTION) });
    fireEvent.click(await screen.findByRole("button", { name: "Stop watching" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(/everything seen so far is deleted/)).toBeTruthy();
    expect(server.calls.filter(({ method }) => method === "PUT")).toEqual([]);
    fireEvent.click(dialog.getByRole("button", { name: "Stop watching" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.calls.find(({ method }) => method === "PUT")?.body).toEqual({ enabled: false });
  });

  it("is about the server shown, in the reader's language", async () => {
    await i18n.changeLanguage("fr");
    chooseNode("edge");
    installFakeServer({
      "GET /nodes": { nodes: [managedNode()] },
      "GET /attack-watch": () => OFF,
      "GET /nodes/edge/attack-watch": () => ON,
    });
    renderApp(PAGE);
    const row = await rowOf("203.0.113.7");
    expect(row.getByText("Pays-Bas · Example Hosting")).toBeTruthy();
    expect(row.getByText("shop/web, le panneau")).toBeTruthy();
    expect(screen.getByText(/^Rien n'est bloqué · /)).toBeTruthy();
  });
});
