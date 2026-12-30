import type { CheckedPageView, PageProblem } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import {
  comparePages,
  countPages,
  doubtful,
  namesOf,
  type SeenPage,
  wasThere,
  withSecondLook,
} from "./compare";

const problem = (code: PageProblem["code"], status: number | null = null): PageProblem => ({
  level: "error",
  code,
  detail: null,
  url: null,
  status,
  count: 1,
});

const view = (change: Partial<CheckedPageView> = {}): CheckedPageView => ({
  status: (change.problems ?? []).some(({ level }) => level === "error") ? "failed" : "passed",
  httpStatus: 200,
  url: "https://shop.example/about",
  title: "About",
  words: 200,
  durationMs: 500,
  picture: null,
  problems: [],
  ...change,
});

const page = (change: Partial<CheckedPageView> = {}, where: Partial<SeenPage> = {}): SeenPage => ({
  service: "web",
  path: "/about",
  device: "desktop",
  view: view(change),
  ...where,
});

const OWN = new Set(["shop.example", "api.shop.example"]);

const worseAfter = (before: Partial<CheckedPageView>, after: Partial<CheckedPageView>) =>
  comparePages([page(before)], [page(after)], OWN)[0]?.worse;

const scriptError = (detail: string): PageProblem => ({ ...problem("script-error"), detail });
const request = (
  url: string,
  status: number | null,
  level: PageProblem["level"] = "warning",
): PageProblem => ({
  ...problem(status === null ? "request-failed" : "request-status", status),
  detail: status === null ? "ERR_CONNECTION_REFUSED" : null,
  url,
  level,
});

describe("what makes a page worse", () => {
  it("is an error where there was none", () => {
    expect(worseAfter({}, { problems: [problem("http-status", 500)] })).toEqual(["broken"]);
    expect(worseAfter({}, { problems: [problem("script-error")] })).toEqual(["broken"]);
  });

  it("is another error, and never the one that was already there", () => {
    const known = [problem("script-error")];
    expect(worseAfter({ problems: known }, { problems: known })).toEqual([]);
    expect(worseAfter({ problems: known }, { problems: [...known, problem("http-status", 500)] })).toEqual([
      "new-error",
    ]);
    expect(
      worseAfter({ problems: [problem("http-status", 404)] }, { problems: [problem("http-status", 500)] }),
    ).toEqual(["new-error"]);
  });

  it("is another error in a script, and not the same one in a new build", () => {
    const known = [scriptError("Cannot read properties of undefined (reading 'price')")];
    const other = [...known, scriptError("Cart is closed")];
    expect(worseAfter({ problems: known }, { problems: other })).toEqual(["new-error"]);

    const built = (name: string, file: string) => [
      scriptError(`${name} is not a function at https://shop.example/js/${file}`),
    ];
    expect(
      worseAfter({ problems: built("t", "app.4f1c9a.js") }, { problems: built("qe", "app.77b0e2.js") }),
    ).toEqual([]);
  });

  it("is another script or style sheet of its own that does not come, and not the same one renamed", () => {
    const missing = (path: string) => [request(`https://shop.example${path}`, 404, "error")];
    expect(
      worseAfter({ problems: missing("/js/map.4f1c9a.js") }, { problems: missing("/js/map.77b0e2.js") }),
    ).toEqual([]);
    expect(
      worseAfter(
        { problems: missing("/js/map.js") },
        { problems: [...missing("/js/map.js"), ...missing("/css/theme.css")] },
      ),
    ).toEqual(["new-error"]);
  });

  it("is something it asks the project's own sites for that fails now", () => {
    const api = "https://api.shop.example/products?page=1";
    expect(worseAfter({}, { problems: [request(api, 502)] })).toEqual(["failing-requests"]);
    expect(worseAfter({}, { problems: [request(api, null)] })).toEqual(["failing-requests"]);
    // It failed already, in its own way, whatever was asked of it.
    expect(
      worseAfter(
        { problems: [request("https://api.shop.example/products?page=2", 500)] },
        { problems: [request(api, 502)] },
      ),
    ).toEqual([]);
  });

  it("is not an answer that says no, nor somebody else's site that fails", () => {
    expect(worseAfter({}, { problems: [request("https://api.shop.example/me", 403)] })).toEqual([]);
    expect(worseAfter({}, { problems: [request("https://stats.example/collect", 503)] })).toEqual([]);
  });

  it("can't be a request that fails now when too much was wrong before to know them all", () => {
    const many = Array.from({ length: 20 }, (_, index) => request(`https://ads.example/${index}`, 404));
    expect(
      worseAfter({ problems: many }, { problems: [request("https://api.shop.example/products", 502)] }),
    ).toEqual([]);
  });

  it("is never a warning, a title, or a page that takes longer", () => {
    const warning: PageProblem = { ...problem("wide-page"), level: "warning" };
    expect(worseAfter({}, { problems: [warning], title: "Who we are", durationMs: 9000 })).toEqual([]);
  });

  it("is an address that leads elsewhere, whatever its query, its fragment or its last slash", () => {
    const at = (url: string) => worseAfter({}, { url });
    expect(at("https://shop.example/user/login?destination=/about")).toEqual(["moved"]);
    expect(at("https://other.example/about")).toEqual(["moved"]);
    expect(at("https://shop.example/about/")).toEqual([]);
    expect(at("https://shop.example/about?session=8f3a#top")).toEqual([]);
    expect(at("chrome-error://chromewebdata/")).toEqual([]);
  });

  it("is not an address that already led each screen somewhere else", () => {
    const before = [
      page({ url: "https://shop.example/offers/12" }),
      page({ url: "https://shop.example/offers/31" }, { device: "phone" }),
    ];
    const after = [
      page({ url: "https://shop.example/offers/7" }),
      page({ url: "https://shop.example/offers/55" }, { device: "phone" }),
    ];
    expect(comparePages(before, after, OWN).flatMap(({ worse }) => worse)).toEqual([]);
  });

  it("is more than half of its words gone, unless it never had many", () => {
    expect(worseAfter({ words: 200 }, { words: 99 })).toEqual(["emptied"]);
    expect(worseAfter({ words: 200 }, { words: 100 })).toEqual([]);
    expect(worseAfter({ words: 19 }, { words: 0 })).toEqual([]);
  });
});

describe("the pages side by side", () => {
  it("keep those that got worse first, and say what was not seen again", () => {
    const pages = comparePages(
      [page({}, { path: "/" }), page(), page({}, { path: "/contact" })],
      [page({}, { path: "/" }), page({ problems: [problem("blank")] })],
      OWN,
    );
    expect(pages.map(({ path, worse, after }) => [path, worse, after === null])).toEqual([
      ["/about", ["broken"], false],
      ["/", [], false],
      ["/contact", [], true],
    ]);
    expect(countPages(pages)).toEqual({ compared: 2, worse: 1 });
    expect(doubtful(pages).map(({ path }) => path)).toEqual(["/about", "/contact"]);
  });

  it("don't mix two sites, nor two screens, and are named once", () => {
    const failing = { problems: [problem("http-status", 500)] };
    const pages = comparePages(
      [page(), page({}, { device: "phone" }), page({}, { service: "front" })],
      [page(failing), page(failing, { device: "phone" }), page({}, { service: "front" })],
      OWN,
    );
    expect(countPages(pages)).toEqual({ compared: 2, worse: 1 });
    expect(namesOf(doubtful(pages))).toEqual(["web /about"]);
  });

  it("take the second look over the first", () => {
    const first = [page({ problems: [problem("timeout")] }), page({}, { path: "/" })];
    const second = [page(), page({}, { path: "/contact" })];
    const looks = withSecondLook(first, second);
    expect(looks.map(({ path, view: seen }) => [path, seen.status])).toEqual([
      ["/about", "passed"],
      ["/", "passed"],
      ["/contact", "passed"],
    ]);
  });

  it("ask no second look at a page that was never there", () => {
    const missing = page({ problems: [problem("unreachable")] });
    expect(wasThere(missing.view)).toBe(false);
    expect(doubtful(comparePages([missing], [], OWN))).toEqual([]);
    expect(wasThere(view({ problems: [problem("script-error")] }))).toBe(true);
  });

  it("count one that nobody could read as one that was not seen", () => {
    const unread = page({ words: null });
    expect(wasThere(unread.view)).toBe(false);
    const pages = comparePages([page()], [unread], OWN);
    expect(pages.map(({ after, worse }) => [after, worse])).toEqual([[null, []]]);
    expect(doubtful(pages)).toHaveLength(1);
    // What kept it from showing is known: that is an answer.
    expect(
      comparePages([page()], [page({ words: null, problems: [problem("timeout")] })], OWN)[0]?.worse,
    ).toEqual(["broken"]);
  });
});
