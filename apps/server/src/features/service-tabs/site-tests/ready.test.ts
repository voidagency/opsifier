import { describe, expect, it } from "vitest";

/** The programs of the test container are plain JavaScript: what they know without a browser is tried here. */
const load = (name: string) => import(new URL(`./runner/${name}.mjs`, import.meta.url).href);
const { authenticator } = await load("one-time-code");
const { Requests } = await load("requests");
const { isWithoutConsent, shortAddress, trackersBut } = await load("trackers");

describe("the codes of an authenticator", () => {
  // The key and the codes of RFC 6238, appendix B.
  const key = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  const address = (query: string) => `otpauth://totp/Example:someone?secret=${key}&${query}`;

  it("are those that the standard gives", () => {
    const { codeAt } = authenticator(address("digits=8"));
    expect(
      [59, 1111111109, 1111111111, 1234567890, 2000000000, 20000000000].map((at) => codeAt(at * 1000)),
    ).toEqual(["94287082", "07081804", "14050471", "89005924", "69279037", "65353130"]);
  });

  it("are the same for a key typed in by hand, with its spaces and in small letters", () => {
    const at = 1111111109_000;
    expect(authenticator("gezd gnbv gy3t qojq gezd gnbv gy3t qojq").codeAt(at)).toBe("081804");
    expect(authenticator(address("digits=6&period=30")).codeAt(at)).toBe("081804");
    expect(() => authenticator("not a key!")).toThrow("letters from A to Z");
  });

  it("can be wrong whatever the clock of the site says, and are not typed as they run out", () => {
    const { codeAt, wrongAt, leftAt } = authenticator(key);
    const now = 1234567890_000;
    const wrong = wrongAt(now);
    expect(wrong).toMatch(/^\d{6}$/);
    const near = Array.from({ length: 41 }, (_, index) => codeAt(now + (index - 20) * 30_000));
    expect(near).not.toContain(wrong);
    expect(leftAt(30_000)).toBe(30_000);
    expect(leftAt(59_000)).toBe(1_000);
  });
});

describe("the tools that measure visitors", () => {
  const all = trackersBut();

  it.each([
    ["https://www.googletagmanager.com/gtm.js?id=GTM-1", "Google Tag Manager", "load"],
    ["https://www.googletagmanager.com/gtag/js?id=G-1", "Google Analytics", "load"],
    ["https://region1.google-analytics.com/g/collect?v=2&tid=G-1", "Google Analytics", "send"],
    // Through a name of the site's own.
    ["https://data.example.com/g/collect?v=2&tid=G-1", "Google Analytics", "send"],
    ["https://www.facebook.com/tr?id=1&ev=PageView", "Meta", "send"],
    ["https://stats.example.com/matomo.php?idsite=1", "Matomo", "send"],
    ["https://www.example.com/js/matomo.js", "Matomo", "load"],
  ])("are known by where they go: %s", (address, name, does) => {
    expect(all.of(address)).toMatchObject({ name, does });
  });

  it.each([
    "https://www.example.com/",
    "https://fonts.example.net/font.woff2",
    "https://www.facebook.com/example",
    "https://www.example.com/?next=https://www.google-analytics.com/g/collect",
  ])("are not seen where there is none: %s", (address) => {
    expect(all.of(address)).toBeNull();
  });

  it("are known by what they keep", () => {
    expect([all.keeping("_ga_ABC"), all.keeping("_fbp"), all.keeping("_pk_id.1.abcd")]).toEqual([
      "Google Analytics",
      "Meta",
      "Matomo",
    ]);
    expect([all.keeping("session"), all.keeping("SSESS1234"), all.keeping("consent")]).toEqual([
      null,
      null,
      null,
    ]);
  });

  it("can be allowed by their name, by their site, or by what they keep", () => {
    const some = trackersBut(["Matomo", "ads.linkedin.com", "_fbp"]);
    expect(some.of("https://stats.example.com/matomo.php?idsite=1")).toBeNull();
    expect(some.of("https://px.ads.linkedin.com/collect/?pid=1")).toBeNull();
    expect(some.keeping("_fbp")).toBeNull();
    expect(some.of("https://www.facebook.com/tr?id=1")).toMatchObject({ name: "Meta" });
  });

  it("can be Google's, as long as they say that nobody agreed", () => {
    const some = trackersBut(["Google consent mode"]);
    const sent = (gcs: string) => `https://region1.google-analytics.com/g/collect?v=2&gcs=${gcs}&tid=G-1`;
    expect(isWithoutConsent(sent("G100"))).toBe(true);
    expect(some.of(sent("G100"))).toBeNull();
    expect(some.of(sent("G111"))).toMatchObject({ does: "send" });
    expect(some.of("https://www.googletagmanager.com/gtm.js?id=GTM-1")).toBeNull();
    expect(some.of("https://connect.facebook.net/en_US/fbevents.js")).toMatchObject({ name: "Meta" });
  });

  it("are written down without what a visitor's address carries", () => {
    expect(shortAddress("https://t.example.com/g/collect?cid=123.456&gcs=G100")).toBe(
      "t.example.com/g/collect (gcs=G100)",
    );
  });
});

describe("what a visit asks for", () => {
  const TOOL = "https://stats.example.com/matomo.js";
  const isOther = (address: string) => new URL(address).hostname !== "www.example.com";

  it("is a tool that loaded once its program came, and not before", () => {
    const requests = new Requests(trackersBut(), isOther);
    requests.asked(`${TOOL}?v=1`);
    expect([...requests.now.notLoaded]).toEqual(["Matomo"]);
    requests.came(`${TOOL}?v=1`);
    expect([...requests.now.notLoaded]).toEqual([]);
    // The next page asks for it again, and the visit leaves before the answer.
    requests.asked(`${TOOL}?v=2`);
    expect([...requests.now.notLoaded]).toEqual([]);
    expect([...requests.now.loaded.keys()]).toEqual(["Matomo: stats.example.com/matomo.js"]);
  });

  it("is counted anew once the visitor has chosen", () => {
    const requests = new Requests(trackersBut(), isOther);
    requests.asked(TOOL);
    const before = requests.now;
    requests.begin();
    // What was asked for before the choice says nothing of what comes after it.
    requests.came(TOOL);
    expect(requests.now.loaded.size).toBe(0);
    requests.asked("https://stats.example.com/matomo.php?idsite=1");
    requests.asked("https://fonts.example.net/font.woff2");
    requests.asked("https://www.example.com/app.js");
    expect([...requests.now.sent.keys()]).toEqual(["Matomo: stats.example.com/matomo.php"]);
    expect([...requests.now.elsewhere]).toEqual(["fonts.example.net"]);
    expect([before.sent.size, before.elsewhere.size]).toEqual([0, 0]);
  });
});
