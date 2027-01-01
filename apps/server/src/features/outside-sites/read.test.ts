import { describeOutsideFinding, type OutsideExpectationInput, outsideExpectation } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { NoAnswer, type Reach, type Shown } from "./reach";
import { readSite } from "./read";
import { type Behaviour, DAY, GOOD, HOST, NOW, StandIn } from "./testing";

const look = (
  reach: Reach,
  expected: OutsideExpectationInput[],
  { witness = "/", signal = new AbortController().signal, limitMs = 60_000 } = {},
) =>
  readSite(
    { now: () => NOW },
    { host: HOST, witness, expectations: expected.map((one) => outsideExpectation.parse(one)) },
    signal,
    { reach, pauseMs: 0, againMs: 0, limitMs },
  );
/** What is found of each thing expected, in short. */
const seen = async (...asked: Parameters<typeof look>) =>
  (await look(...asked)).findings.map(({ state, seen: what }) => `${state} ${what}`);
const said = async (...asked: Parameters<typeof look>) =>
  (await look(...asked)).findings.map((finding) => describeOutsideFinding(finding, "en"));

const closed = (path: string) => ({ kind: "closed", path }) as const;

describe("an address that should be closed", () => {
  it.each([
    [401, "held closed"],
    [403, "held closed"],
    [404, "held closed"],
    [410, "held closed"],
    [405, "broken other_request"],
    [200, "broken open"],
    [204, "broken open"],
    [500, "unmeasured server_error"],
    [503, "unmeasured server_error"],
    [408, "unmeasured server_error"],
    [429, "unmeasured shut_out"],
  ])("answering %i is %s", async (status, expected) => {
    const site = new StandIn({ pages: { "/admin": { status } } });
    expect(await seen(site, [closed("/admin")])).toEqual([expected]);
  });

  it("is still there when it only turns visits down, and says what it takes when it is told", async () => {
    const refusal = (headers: Record<string, string>) => ({ status: 405, headers });
    const site = new StandIn({
      pages: {
        "/edit": refusal({ allow: "OPTIONS, post,DELETE, POST, <b>" }),
        "/send": refusal({}),
        "/odd": refusal({ allow: "GET, HEAD" }),
        "/old": { status: 308, headers: { location: "/new" } },
        "/new": refusal({ allow: "POST" }),
        "/person": refusal({ "x-amzn-waf-action": "captcha" }),
      },
    });
    expect(await said(site, ["/edit", "/send", "/odd", "/old"].map(closed))).toEqual([
      "/edit is there: it answers 405 to a visit, and takes POST, DELETE.",
      "/send is there: it answers 405, so it takes another kind of request.",
      "/odd is there: it answers 405, so it takes another kind of request.",
      "/new is there: it answers 405 to a visit, and takes POST.",
    ]);
    expect(await seen(site, [closed("/person")])).toEqual(["unmeasured robot_check"]);
  });

  it("is closed when a firewall answers in its place, with a 200 as well", async () => {
    const body =
      "<html><body>The requested URL was rejected. Please consult with your administrator.</body></html>";
    const site = new StandIn({ pages: { "/admin": { body } } });
    expect(await seen(site, [closed("/admin")])).toEqual(["held walled"]);
  });

  it("is followed where it leads, as long as it is the site", async () => {
    const to = (location: string) => ({ status: 302, headers: { location } });
    const site = new StandIn({
      pages: {
        "/console": to("/console/"),
        "/console/": {},
        "/old": to("/older"),
        "/older": to(`https://${HOST}/oldest`),
        "/away": to("https://sign-in.example/start?state=secret"),
        "/round": to("/round"),
        "/nowhere": { status: 304 },
      },
    });
    expect(
      await said(site, [
        closed("/console"),
        closed("/old"),
        closed("/away"),
        closed("/round"),
        closed("/nowhere"),
      ]),
    ).toEqual([
      "/console is open: it leads to /console/, which answers 200.",
      "/old is closed: it answers 404.",
      "/away leaves the site, for https://sign-in.example/start. What is there is not looked at.",
      "/round goes from one address to another without end.",
      "/nowhere is closed: it answers 304.",
    ]);
  });

  it("is open once it opened once, whichever server answers next", async () => {
    const site = new StandIn({ pages: { "/admin": [{ status: 200 }, { status: 403 }] } });
    expect(await seen(site, [closed("/admin")])).toEqual(["broken open"]);
  });
});

describe("a site that nobody can read", () => {
  const all: OutsideExpectationInput[] = [
    closed("/admin"),
    { kind: "page", path: "/fr" },
    { kind: "header", path: "/", name: "x-frame-options", rule: "present" },
    { kind: "redirect", path: "/old", to: "/fr" },
    { kind: "https_only" },
  ];

  it("never passes for one that was put right", async () => {
    const down = new StandIn({ pages: { "/": "slow", "/admin": { status: 403 } } });
    expect(await seen(down, all)).toEqual(all.map(() => "unmeasured site_down"));
    // Nothing but the witness was asked, on each look.
    expect(down.asked).toEqual(["/", "/"]);

    const refusing = new StandIn({ pages: { "/": { status: 503 } } });
    expect(await said(refusing, all.slice(0, 1))).toEqual([
      "The site answers 503 for /, which should open. Nothing can be said of this.",
    ]);
    const testing = new StandIn({
      pages: { "/": { status: 403, headers: { "cf-mitigated": "challenge" } } },
    });
    expect(await seen(testing, all.slice(0, 2))).toEqual([
      "unmeasured robot_check",
      "unmeasured robot_check",
    ]);
    expect(await seen(new StandIn({ names: [] }), all.slice(0, 1))).toEqual(["unmeasured site_down"]);
    expect(await seen(new StandIn({ shown: "refused" }), all.slice(0, 1))).toEqual(["unmeasured site_down"]);
  });

  it("is read again before it is said to be so", async () => {
    const site = new StandIn({ pages: { "/": ["cut", {}], "/admin": { status: 403 } } });
    expect(await look(site, all.slice(0, 1))).toMatchObject({
      complete: true,
      findings: [{ key: "closed /admin", state: "held", params: { path: "/admin", status: 403 } }],
    });
  });

  it("is left alone when it says that it is asked too much, or says nothing any more", async () => {
    const paths = ["/a", "/b", "/c", "/d", "/e"];
    const busy = new StandIn({ pages: { "/a": { status: 403 }, "/b": { status: 429 } } });
    expect(await seen(busy, paths.map(closed))).toEqual([
      "held closed",
      "unmeasured shut_out",
      "unmeasured shut_out",
      "unmeasured shut_out",
      "unmeasured shut_out",
    ]);
    expect(busy.asked).toEqual(["/", "/a", "/b", "/", "/b"]);

    const mute = new StandIn({ pages: Object.fromEntries(paths.map((path) => [path, "slow" as const])) });
    expect(await seen(mute, paths.map(closed))).toEqual([
      ...Array(3).fill("unmeasured no_answer"),
      ...Array(2).fill("unmeasured shut_out"),
    ]);
  });

  it("keeps what the first look measured when the second can't see", async () => {
    const site = new StandIn({ pages: { "/": [{}, "refused"], "/fr": { status: 500 } } });
    expect(await seen(site, [{ kind: "page", path: "/fr" }])).toEqual(["broken other_status"]);
  });
});

describe("a page", () => {
  it("says what it should, in its source or to those who read it", async () => {
    const body =
      "<title>Shop</title><h1>Nos&nbsp;offres d&#039;&eacute;t&#233;</h1><script>let a = 'debug';</script>";
    const site = new StandIn({ pages: { "/fr": { body } } });
    const page = (more: object) => ({ kind: "page", path: "/fr", ...more }) as OutsideExpectationInput;
    expect(await seen(site, [page({ contains: ["nos offres d'", "<h1>"] })])).toEqual(["held answers"]);
    expect(await said(site, [page({ contains: ["Shop", "Contact"] })])).toEqual([
      '/fr doesn\'t say "Contact".',
    ]);
    expect(await said(site, [page({ lacks: ["Warning", "DEBUG"] })])).toEqual([
      '/fr says "DEBUG", which should not be there.',
    ]);
    expect(await said(site, [page({ status: 301 })])).toEqual(["/fr answers 200, and 301 was expected."]);
    const moved = { status: 302, headers: { location: "https://other.example/fr" } };
    expect(await said(new StandIn({ pages: { "/fr": moved } }), [page({})])).toEqual([
      "/fr sends visitors to https://other.example/fr (302), and 200 was expected.",
    ]);
  });

  it("is read as a browser reads it, whatever is left open in it", async () => {
    const says = async (body: string, words: string) =>
      await seen(new StandIn({ pages: { "/fr": { body } } }), [
        { kind: "page", path: "/fr", contains: [words] } as OutsideExpectationInput,
      ]);
    expect(await says("<style>p{}</style >Prix : 3 < 5 <b>€</b>", "Prix : 3 < 5 €")).toEqual([
      "held answers",
    ]);
    expect(await says("Prix <!-- 5 €", "Prix 5 €")).toEqual(["broken text_missing"]);
  });

  it.each([
    ["comments that never end", "<!--"],
    ["tags that never end", "<"],
    ["scripts that never end", "<script "],
    ["accents on one letter", "\u0301\u0316"],
  ])("made to be long to read, with %s, takes no time all the same", async (_, unit) => {
    const body = unit.repeat(1_900_000 / Buffer.byteLength(unit));
    const page = { kind: "page", path: "/fr", contains: ["Shop"] } as OutsideExpectationInput;
    const before = performance.now();
    expect(await seen(new StandIn({ pages: { "/fr": { body } } }), [page])).toEqual(["broken text_missing"]);
    expect(performance.now() - before).toBeLessThan(2000);
  });

  it("is no worse for one bad moment", async () => {
    const site = new StandIn({ pages: { "/fr": [{ status: 502 }, {}] } });
    expect(await seen(site, [{ kind: "page", path: "/fr" }])).toEqual(["held answers"]);
  });

  it("too long to be read to its end is not said to lack anything", async () => {
    const body = `Shop${" ".repeat(3 * 1024 * 1024)}Contact`;
    const site = new StandIn({ pages: { "/fr": { body } } });
    const page = (more: object) => [{ kind: "page", path: "/fr", ...more } as OutsideExpectationInput];
    expect(await seen(site, page({ contains: ["Shop"] }))).toEqual(["held answers"]);
    expect(await seen(site, page({ contains: ["Contact"] }))).toEqual(["unmeasured too_large"]);
    expect(await seen(site, page({ lacks: ["Contact"] }))).toEqual(["unmeasured too_large"]);
  });

  it("that a firewall stands in front of can't be judged", async () => {
    const body = "The requested URL was rejected. Please consult with your administrator.";
    const site = new StandIn({ pages: { "/fr": { body } } });
    expect(await seen(site, [{ kind: "page", path: "/fr" }])).toEqual(["unmeasured robot_check"]);
  });
});

describe("a header", () => {
  const header = (rule: string, name = "server", value?: string) =>
    ({
      kind: "header",
      path: "/",
      name,
      rule,
      ...(value === undefined ? {} : { value }),
    }) as OutsideExpectationInput;

  it("is looked for on any answer, an error's as well", async () => {
    const headers = { "x-content-type-options": "nosniff" };
    const site = new StandIn({ pages: { "/nothing-here": { status: 404, headers } } });
    const at = (path: string) =>
      ({ kind: "header", path, name: "X-Content-Type-Options", rule: "contains", value: "NoSniff" }) as const;
    expect(await seen(site, [at("/nothing-here"), at("/")])).toEqual([
      "held header_fits",
      "broken header_missing",
    ]);
  });

  it.each([
    ["nginx/1.26.2", "broken header_version"],
    ["Apache/2.4.62 (Debian)", "broken header_version"],
    ["Engine 11 (https://engine.example)", "broken header_version"],
    ["PHP v8", "broken header_version"],
    ["nginx", "held header_fits"],
    ["AmazonS3", "held header_fits"],
    ["cloudflare", "held header_fits"],
  ])("of %j is %s when it should give no version away", async (server, expected) => {
    const site = new StandIn({ pages: { "/": { headers: { server } } } });
    expect(await seen(site, [header("no_version")])).toEqual([expected]);
  });

  it("is told of with what it holds, but for the value of a cookie", async () => {
    const headers = {
      "set-cookie": "SESS1=abcdef; expires=Thu, 01 Jan 2027 00:00:00 GMT; path=/, lang=fr; Secure",
      "x-powered-by": `PHP/8.1${"!".repeat(300)}\u0007`,
    };
    const site = new StandIn({ pages: { "/": { headers } } });
    const [cookie, engine] = await said(site, [
      header("contains", "set-cookie", "HttpOnly"),
      header("absent", "x-powered-by"),
    ]);
    expect(cookie).toBe(
      '/: set-cookie is "SESS1=…; expires=Thu, 01 Jan 2027 00:00:00 GMT; path=/, lang=…; Secure", and was expected with "HttpOnly".',
    );
    expect(engine).toMatch(
      /^\/: the x-powered-by header is there, "PHP\/8\.1!{191,192}…", and should not be\.$/,
    );
    expect(await seen(site, [header("lacks", "set-cookie", "lang")])).toEqual(["broken header_differs"]);
    expect(await seen(site, [header("absent"), header("present")])).toEqual([
      "held header_fits",
      "broken header_missing",
    ]);
  });

  it("is asked for over plain http when that is where it matters", async () => {
    const plain = `http://${HOST}/`;
    const site = new StandIn({ pages: { [plain]: { status: 301, headers: { server: "nginx/1.26" } } } });
    const one = { ...header("no_version"), plain: true } as OutsideExpectationInput;
    expect(await said(site, [one])).toEqual([
      `${plain}: the server header gives a version away, "nginx/1.26".`,
    ]);
    expect(await said(new StandIn(), [one])).toEqual([
      `${plain} doesn't answer: the connection was refused.`,
    ]);
  });
});

describe("where visitors are sent", () => {
  const to = (location: string, status = 301) => ({ status, headers: { location } });

  it("is the address that was given, however many steps that takes", async () => {
    const site = new StandIn({
      pages: {
        "/old": to("/fr/old"),
        "/fr/old": to(`https://${HOST}/fr/new?from=old`),
        "/fr/new?from=old": {},
        "/partner": to("https://partner.example/start?id=7"),
        "/gone": { status: 410 },
      },
    });
    const goes = (path: string, target: string) => ({ kind: "redirect", path, to: target }) as const;
    expect(
      await said(site, [
        goes("/old", "/fr/new"),
        goes("/partner", "https://partner.example/start"),
        goes("/gone", "/fr/new"),
      ]),
    ).toEqual([
      "/old sends visitors to /fr/new?from=old, as expected.",
      "/partner sends visitors to https://partner.example/start, as expected.",
      "/gone answers 410, and should send visitors to /fr/new.",
    ]);
    expect(
      await said(site, [goes("/old", "/fr/other"), goes("/partner", "https://partner.example/start?id=8")]),
    ).toEqual([
      "/old sends visitors to /fr/new?from=old, and /fr/other was expected.",
      "/partner sends visitors to https://partner.example/start, and https://partner.example/start?id=8 was expected.",
    ]);
  });

  it.each<[Behaviour | undefined, string]>([
    [undefined, "held no_http"],
    [to(`https://${HOST}/`), "held to_https"],
    [to("https://shop.example/"), "held to_https"],
    [{ status: 403 }, "held http_refused"],
    [{}, "broken stays_on_http"],
    [to("http://shop.example/"), "broken to_http"],
    [{ status: 502 }, "unmeasured server_error"],
  ])("over plain http, %j, is %s", async (behaviour, expected) => {
    const site = new StandIn({ pages: behaviour === undefined ? {} : { [`http://${HOST}/`]: behaviour } });
    expect(await seen(site, [{ kind: "https_only" }])).toEqual([expected]);
  });
});

describe("a certificate", () => {
  const expected = [{ kind: "certificate", days: 14 } as const, closed("/admin")];
  const shown = (changes: Partial<Shown>) => new StandIn({ shown: { ...GOOD, ...changes } });

  it("has the days left that it should", async () => {
    expect(await said(shown({}), expected.slice(0, 1))).toEqual([
      "The certificate is valid until 30 January 2027, 60 days from now. It comes from Test Authority.",
    ]);
    expect(await seen(shown({ end: NOW + 14 * DAY }), expected)).toEqual([
      "held certificate_valid",
      "held closed",
    ]);
    expect(await said(shown({ end: NOW + 14 * DAY - 1 }), expected.slice(0, 1))).toEqual([
      "The certificate ends in 13 days, on 14 December 2026.",
    ]);
  });

  it.each([
    ["ended", "certificate_ended"],
    ["too_early", "certificate_too_early"],
    ["other_name", "certificate_other_name"],
    ["untrusted", "certificate_untrusted"],
  ] as const)("that browsers refuse, %s, is named, and hides the pages", async (problem, word) => {
    const site = shown({ problem });
    expect(await seen(site, expected)).toEqual([`broken ${word}`, "unmeasured site_certificate"]);
    expect(site.asked).toEqual([]);
  });

  it("that is only short of its chain hides nothing", async () => {
    const site = shown({ problem: "chain" });
    expect(await seen(site, expected)).toEqual(["broken certificate_chain", "held closed"]);
    expect(new Set(site.trusted)).toEqual(new Set([GOOD.pem]));
  });

  it("is all that is looked at when nothing else is expected", async () => {
    const site = shown({});
    await look(site, expected.slice(0, 1));
    expect(site.asked).toEqual([]);
  });
});

describe("a DNS record", () => {
  const record = (rule: string, value?: string, type = "TXT") =>
    ({
      kind: "dns",
      type,
      name: "shop.example",
      rule,
      ...(value === undefined ? {} : { value }),
    }) as OutsideExpectationInput;

  it("is there or not, and says what it should", async () => {
    const site = new StandIn({
      names: [],
      zone: {
        "TXT shop.example": ["site-verification=abc", "v=spf1 include:mail.example -all"],
        "CAA shop.example": null,
      },
    });
    expect(
      await said(site, [
        record("present"),
        record("contains", "V=SPF1"),
        record("lacks", "+all"),
        record("contains", "v=DMARC1"),
        record("absent"),
        record("lacks", "-all"),
        record("present", undefined, "MX"),
        record("absent", undefined, "MX"),
        record("present", undefined, "CAA"),
      ]),
    ).toEqual([
      "shop.example: the TXT record is as expected.",
      "shop.example: the TXT record is as expected.",
      "shop.example: the TXT record is as expected.",
      'shop.example: the TXT record is "site-verification=abc · v=spf1 include:mail.example -all", and was expected with "v=DMARC1".',
      'shop.example has a TXT record, "site-verification=abc · v=spf1 include:mail.example -all", and should not have one.',
      'shop.example: the TXT record is "site-verification=abc · v=spf1 include:mail.example -all", and was expected without "-all".',
      "shop.example has no MX record.",
      "shop.example: the MX record is as expected.",
      "The DNS didn't answer about the CAA record of shop.example.",
    ]);
    // Asking the DNS is no reason to visit the site, which is down here.
    expect(site.asked).toEqual([]);
  });
});

describe("a reading", () => {
  it("asks for each address once, whatever is expected of it", async () => {
    const site = new StandIn({ pages: { "/": { headers: { "x-frame-options": "DENY" }, body: "Shop" } } });
    const header = (rule: "present" | "no_version") =>
      ({ kind: "header", path: "/", name: "x-frame-options", rule }) as const;
    const { complete, at, findings } = await look(site, [
      { kind: "page", path: "/", contains: ["Shop"] },
      header("present"),
      header("no_version"),
      closed("/admin"),
    ]);
    expect(site.asked).toEqual(["/", "/admin"]);
    expect([complete, at, findings.length]).toEqual([true, "2026-12-01T00:00:00.000Z", 4]);
  });

  it("only looks again at what is not as expected", async () => {
    const site = new StandIn({ pages: { "/admin": {}, "/fr": {} } });
    await look(site, [{ kind: "page", path: "/fr" }, closed("/admin"), closed("/other")]);
    expect(site.asked).toEqual(["/", "/fr", "/admin", "/other", "/", "/admin"]);
  });

  it("says what it had no time for", async () => {
    const site = new StandIn({ pages: { "/a": { status: 403 } } });
    const get = site.get.bind(site);
    site.get = (url, options) =>
      url.pathname === "/b"
        ? new Promise((_, reject) => setTimeout(() => reject(new NoAnswer("slow")), 80))
        : get(url, options);
    expect(await seen(site, ["/a", "/b", "/c"].map(closed), { limitMs: 40 })).toEqual([
      "held closed",
      "unmeasured out_of_time",
      "unmeasured out_of_time",
    ]);
  });

  it("stops when nobody wants it any more", async () => {
    const stop = new AbortController();
    const site = new StandIn();
    const get = site.get.bind(site);
    site.get = (url, options) => {
      stop.abort(new Error("Cancelled."));
      return get(url, options);
    };
    await expect(look(site, [closed("/a"), closed("/b")], { signal: stop.signal })).rejects.toThrow(
      "Cancelled.",
    );
    expect(site.asked).toEqual(["/"]);
  });
});
