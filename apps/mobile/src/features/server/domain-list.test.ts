import type { ProjectWatch } from "@opsifier/contract";
import { describe, expect, it, vi } from "vitest";
import type { Translate } from "../../i18n/I18nProvider";
import { en, fr } from "../../i18n/messages";
import { translate } from "../../i18n/translate";
import { destinationOf, isInTrouble, type OverviewDomain, searchDomains } from "./domain-list";

const domain = (host: string, more: Partial<OverviewDomain> = {}): OverviewDomain =>
  ({
    destination: "service",
    id: host,
    host,
    path: "/",
    https: true,
    tls: "issued",
    projectName: "shop",
    serviceName: "web",
    ...more,
  }) as OverviewDomain;

describe("the domains of a panel", () => {
  const all = [
    domain("b.example.com"),
    domain("a.example.com", { tls: "expired" }),
    domain("old.example.com", {
      destination: "custom",
      servers: [{ url: "http://10.0.0.8", weight: 1 }],
    } as Partial<OverviewDomain>),
  ];

  it("are found by their name or by where they lead", () => {
    expect(searchDomains(all, "").map(({ host }) => host)).toEqual([
      "a.example.com",
      "b.example.com",
      "old.example.com",
    ]);
    expect(searchDomains(all, "SHOP a.").map(({ host }) => host)).toEqual(["a.example.com"]);
    expect(searchDomains(all, "10.0.0.8").map(({ host }) => host)).toEqual(["old.example.com"]);
    expect(destinationOf(all[0] as OverviewDomain)).toBe("shop / web");
  });

  it("ask for a look when their certificate does, never without HTTPS", () => {
    expect(all.filter(isInTrouble).map(({ host }) => host)).toEqual(["a.example.com"]);
    expect(isInTrouble(domain("c.example.com", { https: false, tls: "pending" }))).toBe(false);
  });
});

vi.mock("expo-router", () => ({}));
vi.mock("../project/SecurityPage", () => ({ SEVERITIES: [], severityTone: {} }));
vi.mock("../../i18n/I18nProvider", () => ({}));
vi.mock("../../state/ServerContext", () => ({}));
vi.mock("../../state/use-server-query", () => ({}));
vi.mock("../../ui/components", () => ({}));
vi.mock("../../ui/kit/QueryScreen", () => ({}));
vi.mock("../../ui/kit/Rows", () => ({}));
vi.mock("../../ui/navigation", () => ({}));

describe("the security watch", () => {
  it("shows the worst project first", async () => {
    const { worstFirst } = await import("./WatchPage");
    const project = (projectName: string, critical: number, high: number, total: number) =>
      ({
        projectName,
        open: { counts: { critical, high, medium: 0, low: 0, unknown: 0 }, total },
      }) as unknown as ProjectWatch;
    const order = worstFirst([
      project("quiet", 0, 0, 0),
      project("many", 0, 4, 90),
      project("worst", 1, 0, 1),
      project("few", 0, 4, 5),
    ]);
    expect(order.map(({ projectName }) => projectName)).toEqual(["worst", "many", "few", "quiet"]);
  });

  it("does not take a project nobody read for a clean one", async () => {
    const { isUnread } = await import("./WatchPage");
    const project = (total: number, states: string[] | undefined) =>
      ({ open: { total }, services: states?.map((state) => ({ state })) }) as unknown as ProjectWatch;
    expect(isUnread(project(0, ["never", "unknown", "left_out"]))).toBe(true);
    expect(isUnread(project(0, ["left_out"]))).toBe(true);
    expect(isUnread(project(0, ["read", "never"]))).toBe(false);
    expect(isUnread(project(3, ["never"]))).toBe(false);
    // An older panel does not say.
    expect(isUnread(project(0, undefined))).toBe(false);
  });

  it("is only good news once every service was read", async () => {
    const { toneOf, noneText } = await import("./WatchPage");
    const project = (total: number, states: string[] | undefined) =>
      ({
        open: { counts: { critical: 0, high: 0, medium: total, low: 0, unknown: 0 }, total },
        services: states?.map((state) => ({ state })),
      }) as unknown as ProjectWatch;
    expect(toneOf(project(0, ["read", "read", "left_out"]))).toBe("ok");
    expect(toneOf(project(0, ["read", "never"]))).toBe("off");
    expect(toneOf(project(0, ["never"]))).toBe("off");
    expect(toneOf(project(2, ["read", "never"]))).toBe("busy");
    expect(toneOf(project(0, undefined))).toBe("ok");
    const said = (...projects: ProjectWatch[]) =>
      noneText(((key: string) => key) as unknown as Translate, "title", projects);
    expect(said(project(0, ["read"]), project(0, ["read"]))).toBe("project.security.none");
    expect(said(project(0, ["read"]), project(0, ["unknown"]))).toBe("project.security.noneSoFar");
    expect(said(project(0, ["never"]), project(0, ["unknown"]))).toBe("panel.security.unread");
    expect(said(project(0, undefined))).toBe("project.security.none");
  });

  it("counts what was read, in words that agree with it", () => {
    const key = "panel.security.read";
    const inFrench = (count: number) => translate(fr, "fr", key, { count, all: 3 });
    expect([inFrench(1), inFrench(2)]).toEqual(["1 service lu sur 3", "2 services lus sur 3"]);
    expect(translate(en, "en", key, { count: 1, all: 3 })).toBe("1 of 3 services read");
  });
});
