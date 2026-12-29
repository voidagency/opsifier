import type { ProjectWatch } from "@opsifier/contract";
import { describe, expect, it, vi } from "vitest";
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
});
