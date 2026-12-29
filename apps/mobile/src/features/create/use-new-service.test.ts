import { describe, expect, it, vi } from "vitest";

vi.mock("expo-router", () => ({ useRouter: () => ({}) }));
vi.mock("../../i18n/I18nProvider", () => ({ useI18n: () => ({}) }));
vi.mock("../../state/ServerContext", () => ({ useServer: () => ({}) }));
vi.mock("../../state/use-server-query", () => ({ useCall: () => ({}) }));
vi.mock("../../ui/navigation", () => ({ routes: {} }));

const { isServiceName, nameFrom } = await import("./use-new-service");

describe("the name offered for a new service", () => {
  it("comes from the image or the repository", () => {
    expect(nameFrom("ghcr.io/owner/app:1.2")).toBe("app");
    expect(nameFrom("Owner/My.App")).toBe("my-app");
    expect(nameFrom("nginx@sha256:abcdef")).toBe("nginx");
    expect(nameFrom("localhost:5000/team/site")).toBe("site");
  });

  it("is always one the panel takes, or nothing", () => {
    for (const reference of ["owner/__x__", "owner/é", "-", "", `owner/${"a".repeat(90)}`]) {
      const name = nameFrom(reference);
      expect(name === "" || isServiceName(name), reference).toBe(true);
    }
  });
});
