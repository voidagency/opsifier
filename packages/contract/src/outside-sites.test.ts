import { describe, expect, it } from "vitest";
import {
  type OutsideExpectationInput,
  outsideExpectation,
  outsideExpectationKey,
  outsidePath,
  outsideSeen,
  outsideVerdict,
  saveOutsideSiteRequest,
} from "./outside-sites";
import { describeOutsideFinding } from "./outside-words";

const site = (changes: object = {}) =>
  saveOutsideSiteRequest.safeParse({
    host: "www.shop.example",
    name: "Shop",
    expectations: [{ kind: "page", path: "/" }],
    ...changes,
  });
const messages = (changes: object) =>
  site(changes).error?.issues.map(({ path, message }) => `${path.join(".")}: ${message}`) ?? [];

describe("a site that runs elsewhere", () => {
  it("is only read on demand, and tells what changes, until somebody says otherwise", () => {
    expect(site().data).toMatchObject({
      witness: "/",
      schedule: null,
      notify: true,
      project: null,
      reference: null,
      expectations: [{ kind: "page", path: "/", status: 200, contains: [], lacks: [] }],
    });
  });

  it.each(["localhost", "10.0.0.1", "https://www.shop.example", "shop.example:8443", "shop.example/fr", ""])(
    "is known by a full name, which %j is not",
    (host) => {
      expect(site({ host }).success).toBe(false);
    },
  );

  it("is not asked more than every quarter of an hour", () => {
    expect(messages({ schedule: "*/15 * * * *" })).toEqual([]);
    expect(messages({ schedule: "30 3 * * 1" })).toEqual([]);
    expect(messages({ schedule: "*/5 * * * *" })).toEqual([
      "schedule: Leave at least 15 minutes between two readings",
    ]);
    // Far apart most of the time, and close to each other once an hour.
    expect(messages({ schedule: "0,59 * * * *" })).toEqual([
      "schedule: Leave at least 15 minutes between two readings",
    ]);
    expect(messages({ schedule: "every day" })[0]).toMatch(/^schedule: /);
  });

  it("expects one thing at least, and nothing twice", () => {
    expect(messages({ expectations: [] })).toEqual(["expectations: Expect one thing at least"]);
    expect(
      messages({
        expectations: [
          { kind: "closed", path: "/install.php" },
          { kind: "page", path: "/install.php" },
          { kind: "closed", path: "/install.php" },
        ],
      }),
    ).toEqual(["expectations.2: This is expected twice"]);
  });
});

describe("a path", () => {
  it.each(["/", "/fr/contact", "/user/login?_format=json", "/files/..%2fsettings", "/a%20b", "/.env"])(
    "%j is asked for as it is written",
    (path) => {
      expect(outsidePath.safeParse(path).success).toBe(true);
    },
  );

  it.each([
    "",
    "fr",
    "//evil.example/",
    "/a/../b",
    "/a b",
    "/é",
    "/a#b",
    "/a\\b",
    "/%2e%2e/b",
    '/"',
    "/a\nb",
  ])("%j is not one a browser asks for that way", (path) => {
    expect(outsidePath.safeParse(path).success).toBe(false);
  });
});

describe("an expectation", () => {
  it("compares a value when its rule needs one, and only then", () => {
    const header = (more: object) =>
      outsideExpectation.safeParse({ kind: "header", path: "/", name: "Server", ...more }).success;
    expect([header({ rule: "absent" }), header({ rule: "contains", value: "nginx" })]).toEqual([true, true]);
    expect([header({ rule: "absent", value: "nginx" }), header({ rule: "lacks" })]).toEqual([false, false]);
  });

  it("keeps its key when what is hoped for changes, and its history with it", () => {
    const key = (one: OutsideExpectationInput) => outsideExpectationKey(outsideExpectation.parse(one));
    expect(key({ kind: "page", path: "/fr", contains: ["Accueil"] })).toBe(
      key({ kind: "page", path: "/fr" }),
    );
    expect(key({ kind: "certificate", days: 30 })).toBe(key({ kind: "certificate" }));
    expect(key({ kind: "header", path: "/", name: "Server", rule: "no_version" })).toBe(
      "header / server no_version",
    );
    expect(key({ kind: "header", path: "/", name: "server", rule: "no_version", plain: true })).toBe(
      "header http / server no_version",
    );
    expect(
      key({ kind: "dns", type: "TXT", name: "_dmarc.shop.example", rule: "contains", value: "v=DMARC1" }),
    ).toBe("dns TXT _dmarc.shop.example contains v=DMARC1");
  });
});

describe("the verdict", () => {
  it("never takes a site nobody could read for one that was put right", () => {
    const of = (...states: ("held" | "broken" | "unmeasured")[]) =>
      outsideVerdict(states.map((state) => ({ state })));
    expect([of("held", "held"), of("held", "unmeasured"), of("unmeasured", "broken", "held")]).toEqual([
      "held",
      "unmeasured",
      "broken",
    ]);
  });
});

describe("what was seen", () => {
  const params = {
    path: "/install.php",
    status: 200,
    expected: "max-age",
    to: "/fr",
    name: "server",
    value: "nginx/1.2",
    rule: "contains",
    text: "Accueil",
    type: "TXT",
    names: "other.example",
    issuer: "Test CA",
    days: 3,
    end: "2027-01-03T23:59:59.000Z",
    start: "2027-02-01T00:00:00.000Z",
    witness: "/",
    why: "slow",
  };

  it.each(outsideSeen.options)("%s is one sentence in both languages, with nothing left out", (seen) => {
    const [en, fr] = (["en", "fr"] as const).map((language) =>
      describeOutsideFinding({ seen, params }, language),
    );
    for (const sentence of [en, fr]) {
      expect(sentence).toMatch(/^[A-Z/_a-z].*\.$/);
      expect(sentence).not.toMatch(/undefined|NaN|\[object/);
    }
    expect(fr).not.toBe(en);
  });

  it("reads as somebody would say it", () => {
    const say = (seen: (typeof outsideSeen.options)[number], more = {}) =>
      describeOutsideFinding({ seen, params: { ...params, ...more } }, "fr");
    expect(say("open")).toBe("/install.php est ouverte : elle répond 200.");
    const turned = { path: "/edit", status: 405 };
    expect(say("other_request", { ...turned, methods: "POST" })).toBe(
      "/edit existe : elle répond 405 à une visite, et accepte POST.",
    );
    expect(describeOutsideFinding({ seen: "other_request", params: turned }, "fr")).toBe(
      "/edit existe : elle répond 405, donc elle accepte une autre sorte de requête.",
    );
    const sent = { path: "/", status: 302, to: "https://shop.example/", expected: 200 };
    expect(say("other_status", sent)).toBe(
      "/ envoie vers https://shop.example/ (302), au lieu de répondre 200.",
    );
    expect(say("certificate_ends")).toBe("Le certificat se termine dans 3 jours, le 3 janvier 2027.");
    expect(say("certificate_ends", { days: 1 })).toBe(
      "Le certificat se termine dans 1 jour, le 3 janvier 2027.",
    );
    expect(say("header_differs")).toBe(
      "/install.php : server vaut « nginx/1.2 », on l'attendait avec « max-age ».",
    );
    expect(say("site_down")).toBe(
      "Le site ne répond pas : la réponse a trop tardé. On ne peut rien en dire.",
    );
  });
});
