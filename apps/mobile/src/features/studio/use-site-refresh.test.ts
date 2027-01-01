import { goesWithStudioApp, type StudioApp } from "@opsifier/contract";
import { describe, expect, it, vi } from "vitest";
import type { Translate } from "../../i18n/I18nProvider";

vi.mock("../../i18n/I18nProvider", () => ({ useI18n: () => ({}) }));
vi.mock("../../state/ServerContext", () => ({ useServer: () => ({}) }));
vi.mock("../../ui/describe-error", () => ({ describeError: () => "" }));

const { refreshTrouble, siteNotice } = await import("./use-site-refresh");

const t = ((key: string, values?: Record<string, unknown>) =>
  `${key}${values === undefined ? "" : ` ${Object.values(values).join(" ")}`}`) as unknown as Translate;
const site: NonNullable<StudioApp["site"]> = {
  project: "shop-copy",
  service: "site",
  folders: [{ from: "themes", to: "/srv/site/themes" }],
  shows: null,
  host: null,
  refresh: null,
  php: false,
};

describe("a project on a site that keeps its image, on the phone", () => {
  it("says what its command printed last, and nothing when it went well", () => {
    expect(refreshTrouble({ ok: true, code: 0, output: "Caches emptied" }, t)).toBeNull();
    expect(refreshTrouble({ ok: false, code: 3, output: "" }, t)).toBe("studio.site.commandFailed 3");
    expect(refreshTrouble({ ok: false, code: null, output: " " }, t)).toBe("studio.site.tooLong");
    const long = refreshTrouble({ ok: false, code: 1, output: `${"x".repeat(2000)} No database\n` }, t);
    expect(long?.split("\n")[1]).toHaveLength(400);
    expect(long?.endsWith("No database")).toBe(true);
  });

  it("says why the site has nothing to show", () => {
    expect(siteNotice({ site, siteStatus: "stopped" }, t)).toBe("studio.site.stopped shop-copy/site");
    expect(siteNotice({ site, siteStatus: "undeployed" }, t)).toBe("studio.site.stopped shop-copy/site");
    expect(siteNotice({ site, siteStatus: "failing" }, t)).toBe("studio.site.failing shop-copy/site");
    expect(siteNotice({ site, siteStatus: null }, t)).toBe("studio.site.gone shop-copy/site");
    expect(siteNotice({ site, siteStatus: "starting" }, t)).toBeNull();
    expect(siteNotice({ site, siteStatus: "running" }, t)).toBeNull();
    // Any other project has none.
    expect(siteNotice({ site: null, siteStatus: null }, t)).toBeNull();
  });

  it("knows what goes with a project that is taken out", () => {
    const setup = {
      directory: "",
      node: "24" as const,
      install: null,
      command: "yarn dev",
      port: 3000,
      host: null,
    };
    const app = { site: null, agentMode: "own" as const, setup, project: "studio-theme" };
    expect(goesWithStudioApp(app)).toBe("project");
    expect(goesWithStudioApp({ ...app, project: "shop-copy" })).toBe("place");
    expect(goesWithStudioApp({ ...app, project: "shop-copy", setup: null, site })).toBe("window");
    // As before for what an agent server of their own, or the Studio's Vite, makes for the others.
    expect(goesWithStudioApp({ ...app, project: "tools", setup: null })).toBe("project");
    expect(goesWithStudioApp({ ...app, project: "tools", agentMode: "shared" })).toBe("project");
  });
});
