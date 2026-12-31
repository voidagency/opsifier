import type { CheckedPageView, PageProblem } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import {
  comparePages,
  countPages,
  doubtful,
  errorsIn,
  namesOf,
  notReadyIn,
  type SeenPage,
  stillShown,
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
  fingerprint: null,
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

describe("what may only need time to start", () => {
  const notReady = (before: PageProblem[], after: PageProblem[]) =>
    comparePages([page({ problems: before })], [page({ problems: after })], OWN).flatMap((one) =>
      notReadyIn(one, OWN),
    );

  it("is what a proxy answers for: the page, or what it asks the project's own sites for", () => {
    for (const status of [502, 503, 504]) {
      expect(notReady([], [problem("http-status", status)])).toEqual(["/about"]);
      expect(notReady([], [request("https://api.shop.example/news?page=2", status)])).toEqual([
        "https://api.shop.example/news?page=2",
      ]);
    }
  });

  it("is a page that nothing answers for: a program can take visits long before it is ready", () => {
    expect(notReady([], [problem("timeout")])).toEqual(["/about"]);
    expect(notReady([], [problem("unreachable")])).toEqual(["/about"]);
    expect(notReady([problem("timeout")], [problem("timeout")])).toEqual([]);
  });

  it("is nothing that a program answers itself, nor what failed already, nor somebody else's", () => {
    expect(notReady([], [problem("http-status", 500), request("https://shop.example/api", 500)])).toEqual([]);
    expect(notReady([], [request("https://shop.example/api", null)])).toEqual([]);
    const known = request("https://shop.example/api", 502);
    expect(notReady([known], [known, problem("script-error")])).toEqual([]);
    expect(notReady([], [request("https://maps.example/tiles", 502), problem("script-error")])).toEqual([]);
  });

  it("is nothing in a page that is as it was, or that nobody saw again", () => {
    const [unseen] = comparePages([page()], [], OWN);
    expect(unseen && notReadyIn(unseen, OWN)).toEqual([]);
    expect(notReady([problem("http-status", 503)], [problem("http-status", 503)])).toEqual([]);
  });
});

describe("the errors behind a page that got worse", () => {
  const errors = (before: Partial<CheckedPageView>, after: Partial<CheckedPageView>) =>
    comparePages([page(before)], [page(after)], OWN).flatMap((one) => errorsIn(one, OWN));
  const news = "https://api.shop.example/news?page=2";

  it("are its own, then those of what it asks the project's own sites for", () => {
    const broken = { httpStatus: 500, problems: [problem("http-status", 500), request(news, 501)] };
    expect(errors({}, broken)).toEqual([
      ["https://shop.example/about", 500],
      [news, 501],
    ]);
  });

  it("are also a page that is gone, unless it was refused all along", () => {
    const gone = { httpStatus: 404, problems: [problem("http-status", 404)] };
    expect(errors({}, gone)).toEqual([["https://shop.example/about", 404]]);
    const refused = { httpStatus: 403, problems: [problem("http-status", 403)] };
    expect(errors({ ...refused, words: 200 }, { ...refused, words: 0 })).toEqual([]);
  });

  it("are neither what a proxy answers, nor what failed already, nor somebody else's, nor a refusal", () => {
    const proxied = { httpStatus: 502, problems: [problem("http-status", 502), request(news, 503)] };
    expect(errors({}, proxied)).toEqual([]);
    expect(errors({ problems: [request(news, 500)] }, { words: 0, problems: [request(news, 500)] })).toEqual(
      [],
    );
    expect(errors({}, { words: 0, problems: [request("https://maps.example/tiles", 500)] })).toEqual([]);
    expect(errors({}, { words: 0, problems: [request(news, 401)] })).toEqual([]);
  });

  it("are none when the page is as it was, or when nobody saw it again", () => {
    expect(errors({}, {})).toEqual([]);
    expect(comparePages([page()], [], OWN).flatMap((one) => errorsIn(one, OWN))).toEqual([]);
  });
});

describe("what the version that left still shows", () => {
  const PHONE = { device: "phone" } as const;
  /** What a page said at first, with the version that left, and once the one before was back. */
  const said = (
    texts: readonly [first: string | null, then: string | null, now: string | null],
    where: Partial<SeenPage> = {},
  ) => {
    const [first, then, now] = texts.map((fingerprint) => page({ fingerprint }, where)) as [
      SeenPage,
      SeenPage,
      SeenPage,
    ];
    return { left: comparePages([first], [then], OWN), now: comparePages([first], [now], OWN) };
  };
  const both = (...looks: ReturnType<typeof said>[]) =>
    stillShown(
      looks.flatMap(({ left }) => left),
      looks.flatMap(({ now }) => now),
    );

  it("is a page that says word for word what it said with it", () => {
    expect(both(said(["old", "new", "new"]))).toEqual(["web /about"]);
    expect(both(said(["old", "new", "new"]), said(["old", "new", "new"], PHONE))).toEqual(["web /about"]);
  });

  it("is not one that is as it was, nor one on which both versions say the same", () => {
    expect(both(said(["old", "new", "old"]))).toEqual([]);
    expect(both(said(["same", "same", "same"]))).toEqual([]);
    // Nothing tells the versions apart on a phone: the computer decides.
    expect(both(said(["old", "new", "new"]), said(["same", "same", "same"], PHONE))).toEqual(["web /about"]);
  });

  it("is not one that changes by itself from one visit to the next", () => {
    expect(both(said(["9:01", "9:02", "9:03"]))).toEqual([]);
    expect(both(said(["one", "two", "two"]), said(["one", "two", "one"], PHONE))).toEqual([]);
  });

  it("is not guessed when a page was not read, or by an earlier version of the panel", () => {
    expect(both(said([null, "new", "new"]))).toEqual([]);
    expect(both(said(["old", null, "new"]))).toEqual([]);
    expect(both(said(["old", "new", null]))).toEqual([]);
    const { left, now } = said(["old", "new", "new"]);
    const earlier = left.map(({ after, ...one }) => ({
      ...one,
      after: after && { ...after, fingerprint: undefined },
    }));
    expect(stillShown(earlier as never, now)).toEqual([]);
    expect(stillShown([], now)).toEqual([]);
  });

  it("is told page by page, and site by site", () => {
    const front = { service: "front", path: "/" };
    expect(both(said(["old", "new", "new"]), said(["old", "new", "old"], front))).toEqual(["web /about"]);
    expect(both(said(["old", "new", "new"]), said(["old", "new", "new"], front))).toEqual([
      "web /about",
      "front /",
    ]);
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
