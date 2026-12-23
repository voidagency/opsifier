import { defaultNotificationEvents, type NotificationEvents } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NewsFinding } from "../../core/db/schema";
import { createTestContext, type TestContext } from "../../testing/harness";
import { insertChannel, listDeliveries } from "../notifications/repo";
import { PANEL_DOMAIN_KEY } from "../server/panel-host";
import { putSetting } from "../system/repo";
import { MAX_WAIT_MS, noteNews, REMIND_AFTER_MS, SETTLE_MS, summaryOf, tellNews } from "./news";
import { listNews, type NewsRow } from "./repo";

const finding = (advisory: string, changes: Partial<NewsFinding> = {}): NewsFinding => ({
  key: `${advisory}|openssl|3.0.1`,
  advisory,
  packageName: "openssl",
  installedVersion: "3.0.1",
  fixedVersion: "3.0.2",
  severity: "high",
  ...changes,
});

let nextId = 1;
const news = (row: Partial<NewsRow> & Pick<NewsRow, "kind">): NewsRow => ({
  id: nextId++,
  projectName: "shop",
  place: "shop/web",
  findings: [],
  reason: null,
  windowDay: null,
  createdAt: new Date(0),
  ...row,
});
const inService = (kind: "new" | "fixed", place: string, ...findings: NewsFinding[]) =>
  news({ kind, place, projectName: place.split("/")[0] ?? "", findings });

describe("what a night has to say", () => {
  it("names a flaw once, however many services have it, the worst first", () => {
    const curl = { packageName: "curl", installedVersion: "8.1", key: "CVE-2|curl|8.1" };
    const parts = summaryOf([
      ...["a", "b", "c", "d", "e"].map((name) =>
        inService("new", `${name}/web`, finding("CVE-1", { fixedVersion: null })),
      ),
      inService("new", "a/api", finding("CVE-2", { ...curl, severity: "critical" })),
      inService("new", "b/api", finding("CVE-3"), finding("CVE-1", { fixedVersion: null })),
    ]);
    expect(parts).toEqual([
      {
        name: "vulnerabilityNew",
        headline: "3 new vulnerabilities",
        body: [
          "3 new vulnerabilities, in 7 services of 5 projects: 1 critical, 2 high. A fix exists for 2.",
          "critical CVE-2: curl 8.1, fixed in 3.0.2",
          "  in a/api",
          "high CVE-3: openssl 3.0.1, fixed in 3.0.2",
          "  in b/api",
          "high CVE-1: openssl 3.0.1",
          "  in a/web, b/web, c/web and 3 more",
        ].join("\n"),
      },
    ]);
  });

  it("says nothing of a flaw that a package still has once updated", () => {
    const updated = { installedVersion: "3.0.5", fixedVersion: "3.0.9" };
    const parts = summaryOf([
      inService("new", "shop/web", finding("CVE-1", { ...updated, key: "CVE-1|openssl|3.0.5" })),
      inService("fixed", "shop/web", finding("CVE-1"), finding("CVE-2")),
      // Elsewhere it is new for good.
      inService("new", "shop/api", finding("CVE-1", { ...updated, key: "CVE-1|openssl|3.0.5" })),
    ]);
    expect(parts.map(({ headline }) => headline)).toEqual([
      "1 new vulnerability in shop/api",
      "1 vulnerability no longer found in shop/web",
    ]);
    expect(parts[0]?.body).toContain("CVE-1");
    expect(parts[1]?.body).toContain("CVE-2");
    expect(parts[1]?.body).not.toContain("CVE-1");
  });

  it("says nothing of what came and went, and tells what lasts", () => {
    const parts = summaryOf([
      inService("new", "shop/web", finding("CVE-1"), finding("CVE-2")),
      inService("fixed", "shop/web", finding("CVE-3"), finding("CVE-4")),
      inService("fixed", "shop/web", finding("CVE-1")),
      inService("new", "shop/web", finding("CVE-3")),
    ]);
    expect(parts.map(({ name, headline }) => [name, headline])).toEqual([
      ["vulnerabilityNew", "1 new vulnerability in shop/web"],
      ["vulnerabilityFixed", "1 vulnerability no longer found in shop/web"],
    ]);
    expect(parts[0]?.body).toContain("CVE-2");
    expect(parts[1]?.body).toBe(
      "1 vulnerability no longer found in shop/web:\nhigh CVE-4: openssl 3.0.1, in shop/web",
    );
    expect(
      summaryOf([
        inService("new", "shop/web", finding("CVE-1")),
        inService("fixed", "shop/web", finding("CVE-1")),
      ]),
    ).toEqual([]);
  });

  it("says one reason once, whatever its numbers, with the projects it kept", () => {
    const missed = (projectName: string, reason: string) =>
      news({ kind: "missed", projectName, place: null, reason, windowDay: "2026-12-23" });
    const [part, ...others] = summaryOf([
      ...Array.from({ length: 25 }, (_, index) =>
        missed(`site-${index + 1}`, `The server's memory is at ${81 + (index % 3)}% (limit 80%).`),
      ),
      missed("late", "The window ended before its turn came."),
    ]);
    expect(others).toEqual([]);
    expect(part?.headline).toBe("26 projects not surveyed");
    const lines = part?.body.split("\n") ?? [];
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe(
      "25 projects were not surveyed on 2026-12-23. The server's memory is at 81% (limit 80%).",
    );
    expect(lines[1]).toMatch(/^ {2}site-1, .+, site-20 and 5 more$/);
    expect(lines[2]).toBe("late was not surveyed on 2026-12-23. The window ended before its turn came.");
    expect(lines[3]).toBe("If it goes on, the next message about it is in a week.");
  });

  it("puts together the scans that failed for the same reason", () => {
    const failed = (kind: "scan_failed" | "check_failed", place: string, reason: string) =>
      news({ kind, place, projectName: place.split("/")[0] ?? "", reason });
    const parts = summaryOf([
      failed("scan_failed", "a/web", "The database could not be downloaded."),
      failed("scan_failed", "b/web", "The database could not be downloaded."),
      failed("scan_failed", "c/web", "No such image."),
      failed("check_failed", "a/box", "composer.lock is missing."),
    ]);
    expect(parts).toEqual([
      {
        name: "scanFailed",
        headline: "3 image scans failed",
        body: [
          "3 image scans failed:",
          "a/web, b/web: The database could not be downloaded.",
          "c/web: No such image.",
          "If it goes on, the next message about it is in a week.",
        ].join("\n"),
      },
      {
        name: "depsCheckFailed",
        headline: "1 package check failed",
        body: [
          "1 package check failed:",
          "a/box: composer.lock is missing.",
          "If it goes on, the next message about it is in a week.",
        ].join("\n"),
      },
    ]);
  });

  it("stays short, and counts what it leaves out", () => {
    const many = Array.from({ length: 200 }, (_, index) => finding(`CVE-${index}`));
    const [part] = summaryOf(
      Array.from({ length: 60 }, (_, index) => inService("new", `site-${index}/web`, ...many)),
    );
    expect(part?.headline).toBe("200 new vulnerabilities");
    expect(part?.body).toContain("in 60 services of 60 projects: 200 high.");
    expect(part?.body.endsWith("\nand 185 more.")).toBe(true);
    expect(part?.body.length).toBeLessThan(2500);
  });
});

describe("the watch's message", () => {
  let context: TestContext;
  const told = () => listDeliveries(context.deps.db);

  beforeEach(async () => {
    context = await createTestContext();
    project("shop");
  });
  afterEach(() => context.close());

  const at = () => new Date(context.deps.now());
  function project(name: string): void {
    context.deps.db.$client
      .prepare("INSERT INTO projects (name, created_at, updated_at) VALUES (?,0,0)")
      .run(name);
  }
  function channel(id: string, type: "slack" | "webhook", events: Partial<NotificationEvents> = {}): void {
    insertChannel(context.deps.db, {
      id,
      name: id,
      type,
      config: { type },
      events: { ...defaultNotificationEvents, ...events },
      createdAt: at(),
      updatedAt: at(),
    } as Parameters<typeof insertChannel>[1]);
  }
  const found = (advisory = "CVE-1", projectName = "shop") =>
    noteNews(context.deps, {
      kind: "new",
      projectName,
      place: `${projectName}/web`,
      findings: [finding(advisory)],
    });
  const missed = (projectName = "shop") =>
    noteNews(context.deps, { kind: "missed", projectName, reason: "No room.", windowDay: "2026-12-23" });

  it("waits for a calm moment, goes once, and forgets what it told", () => {
    channel("team", "slack");
    found();
    context.advance(SETTLE_MS - 1);
    tellNews(context.deps, { calm: true });
    context.advance(1);
    tellNews(context.deps, { calm: false });
    expect(told()).toEqual([]);

    tellNews(context.deps, { calm: true });
    tellNews(context.deps, { calm: true });
    expect(told()).toEqual([
      expect.objectContaining({
        event: "vulnerabilityNew",
        title: "Security watch: 1 new vulnerability in shop/web",
      }),
    ]);
    expect(told()[0]?.body.endsWith("\n\nThe Security page of the panel has the details.")).toBe(true);
    expect(listNews(context.deps.db)).toEqual([]);
  });

  it("goes all the same when no moment is calm for hours", () => {
    channel("team", "slack");
    found();
    context.advance(MAX_WAIT_MS - 1);
    found("CVE-2");
    tellNews(context.deps, { calm: false });
    expect(told()).toEqual([]);
    context.advance(1);
    tellNews(context.deps, { calm: false });
    expect(told()).toHaveLength(1);
    expect(told()[0]?.title).toBe("Security watch: 2 new vulnerabilities in shop/web");
  });

  it("gives each channel what it asked for, and a program one request for each kind", () => {
    channel("all", "slack");
    channel("missed-only", "slack", { vulnerabilityNew: false });
    channel("neither", "slack", { vulnerabilityNew: false, scheduleMissed: false });
    channel("program", "webhook");
    putSetting(context.deps.db, PANEL_DOMAIN_KEY, { customDomain: "panel.example.com" }, at());
    found();
    missed();
    context.advance(SETTLE_MS);
    tellNews(context.deps, { calm: true });
    const by = (id: string) => told().filter(({ channelId }) => channelId === id);
    expect(by("all").map(({ title }) => title)).toEqual([
      "Security watch: 1 new vulnerability in shop/web, shop not surveyed",
    ]);
    expect(by("all")[0]?.body).toMatch(/\n\nDetails: https:\/\/panel\.example\.com\/security$/);
    expect(by("missed-only").map(({ title }) => title)).toEqual(["Security watch: shop not surveyed"]);
    expect(by("missed-only")[0]?.body).not.toContain("CVE-1");
    expect(by("neither")).toEqual([]);
    expect(
      by("program")
        .map(({ event }) => event)
        .sort(),
    ).toEqual(["scheduleMissed", "vulnerabilityNew"]);
  });

  it("does not say each night that the same thing fails, but once a week, and when one more does", () => {
    channel("team", "slack");
    project("blog");
    const night = (...projects: string[]) => {
      const before = told().length;
      for (const name of projects) {
        missed(name);
      }
      context.advance(SETTLE_MS);
      tellNews(context.deps, { calm: true });
      context.advance(86_400_000 - SETTLE_MS);
      return told()
        .slice(0, told().length - before)
        .map(({ title }) => title);
    };
    expect(night("shop")).toEqual(["Security watch: shop not surveyed"]);
    expect(night("shop")).toEqual([]);
    expect(night("shop", "blog")).toEqual(["Security watch: 2 projects not surveyed"]);
    for (let more = 0; more < 6; more += 1) {
      expect(night("blog", "shop")).toEqual([]);
    }
    expect(night("blog", "shop")).toEqual(["Security watch: 2 projects not surveyed"]);

    // What is new is told all the same, without what is already known.
    found();
    expect(night("shop")).toEqual(["Security watch: 1 new vulnerability in shop/web"]);
    expect(told()[0]?.body).not.toContain("not surveyed");
    context.advance(REMIND_AFTER_MS);
    expect(night("shop")).toEqual(["Security watch: shop not surveyed"]);
  });

  it("leaves out a project that was removed meanwhile, and says nothing when nothing is left", () => {
    channel("team", "slack");
    found("CVE-1", "gone");
    context.advance(SETTLE_MS);
    tellNews(context.deps, { calm: true });
    expect(told()).toEqual([]);
    expect(listNews(context.deps.db)).toEqual([]);
  });
});
