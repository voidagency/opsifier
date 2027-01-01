import {
  MAX_OUTSIDE_EXPECTATIONS,
  type OutsideExpectation,
  type OutsideSite,
  saveOutsideSiteRequest,
} from "@opsifier/contract";
import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import {
  draftOf,
  expectationsOf,
  hasPlace,
  missingFrom,
  newDraft,
  newHeader,
  newPage,
  newRecord,
  newRedirect,
  presetOf,
  problemsOf,
  refusalsOf,
  requestOf,
  type SiteDraft,
  stillRefused,
  withPreset,
} from "./form";

/** Which sentence is said and with what, whatever the language. */
const t = ((key: string, values?: object) =>
  values === undefined ? key : `${key} ${Object.values(values).join(", ")}`) as unknown as TFunction;

const header = (path: string, more: Partial<Extract<OutsideExpectation, { kind: "header" }>> = {}) =>
  ({ kind: "header", path, name: "x-frame-options", rule: "present", plain: false, ...more }) as const;

/** One of each kind, and each rule, in the order a form has its blocks. */
const EXPECTATIONS: OutsideExpectation[] = [
  { kind: "closed", path: "/admin" },
  { kind: "closed", path: "/private/?draft=1" },
  { kind: "page", path: "/", status: 200, contains: ["Welcome to Shop", "Contact"], lacks: ["Warning"] },
  { kind: "page", path: "/gone", status: 410, contains: [], lacks: [] },
  { kind: "redirect", path: "/old", to: "/new" },
  { kind: "redirect", path: "/docs", to: "https://docs.shop.example/" },
  header("/"),
  header("/", { name: "server", rule: "no_version" }),
  header("/", { name: "server", rule: "no_version", plain: true }),
  header("/", { name: "x-debug", rule: "absent" }),
  header("/", { name: "cache-control", rule: "contains", value: "max-age" }),
  header("/", { name: "cache-control", rule: "lacks", value: "private" }),
  { kind: "https_only" },
  { kind: "certificate", days: 21 },
  { kind: "dns", type: "CAA", name: "shop.example", rule: "present" },
  { kind: "dns", type: "TXT", name: "shop.example", rule: "contains", value: "v=spf1" },
  { kind: "dns", type: "TXT", name: "shop.example", rule: "lacks", value: "old.example" },
  { kind: "dns", type: "AAAA", name: "shop.example", rule: "absent" },
];

const site = (more: Partial<OutsideSite> = {}): OutsideSite => ({
  id: "s1",
  host: "www.shop.example",
  name: "Shop",
  project: "shop",
  reference: "Ticket 12",
  witness: "/health",
  expectations: EXPECTATIONS,
  schedule: "0 */6 * * *",
  notify: false,
  nextAt: null,
  reading: null,
  atWork: null,
  last: null,
  changedBy: null,
  changedAt: "2026-05-01T08:00:00.000Z",
  ...more,
});

/** What a panel would keep of a form. */
const kept = (draft: SiteDraft) => saveOutsideSiteRequest.parse(requestOf(draft));

/** A form that only lacks what a test puts in it. */
const draft = (more: Partial<SiteDraft> = {}): SiteDraft => ({
  ...newDraft(),
  host: "www.shop.example",
  name: "Shop",
  closed: "/admin",
  ...more,
});

describe("a site in a form", () => {
  it("comes out as it went in", () => {
    const { host, name, project, reference, witness, expectations, schedule, notify } = site();
    expect(kept(draftOf(site()))).toEqual({
      host,
      name,
      project,
      reference,
      witness,
      expectations,
      schedule,
      notify,
    });
  });

  it("goes without what was left blank", () => {
    const blank = draftOf(site({ project: null, reference: null, schedule: null }));
    expect(blank).toMatchObject({ project: "", reference: "", schedule: "" });
    expect(kept(blank)).toMatchObject({ project: null, reference: null, schedule: null });
    expect(kept({ ...blank, reference: "  ", schedule: " " })).toMatchObject({
      reference: null,
      schedule: null,
    });
  });

  it("starts empty for a new one, which alerts and is only read on demand", () => {
    expect(newDraft()).toMatchObject({ host: "", name: "", witness: "/", schedule: "", notify: true });
    expect(expectationsOf(newDraft())).toEqual([]);
  });
});

describe("what a form expects", () => {
  const sent = (more: Partial<SiteDraft>) =>
    expectationsOf(draft({ closed: "", ...more })).map(({ expectation }) => expectation);

  it("has the headers with the same rule in one row, with all their addresses", () => {
    const { headers } = draftOf(
      site({
        expectations: [
          header("/"),
          header("/cart", { name: "server", rule: "absent" }),
          header("/shop"),
          header("/", { plain: true }),
          header("/account"),
        ],
      }),
    );
    expect(headers.map(({ name, rule, plain, paths }) => [name, rule, plain, paths])).toEqual([
      ["x-frame-options", "present", false, "/\n/shop\n/account"],
      ["server", "absent", false, "/cart"],
      ["x-frame-options", "present", true, "/"],
    ]);
    expect(sent({ headers })).toEqual([
      header("/"),
      header("/shop"),
      header("/account"),
      header("/cart", { name: "server", rule: "absent" }),
      header("/", { plain: true }),
    ]);
  });

  it("leaves out the rows and the lines nobody wrote in", () => {
    expect(
      sent({
        closed: "\n /admin \n\n/private\n",
        pages: [newPage(), { ...newPage(), path: "/", contains: "\nWelcome\n  \n" }],
        redirects: [newRedirect()],
        headers: [newHeader(), { ...newHeader(), rule: "contains" }],
        records: [newRecord()],
      }),
    ).toEqual([
      { kind: "closed", path: "/admin" },
      { kind: "closed", path: "/private" },
      { kind: "page", path: "/", status: 200, contains: ["Welcome"], lacks: [] },
    ]);
  });

  it("forgets the text of a rule that compares none", () => {
    const row = { value: "nosniff", rule: "present" } as const;
    expect(
      sent({
        headers: [
          { ...newHeader(), ...row, name: "server" },
          { ...newHeader(), ...row },
        ],
        records: [
          { ...newRecord(), ...row, name: "shop.example" },
          { ...newRecord(), ...row },
        ],
      }),
    ).toEqual([
      header("/", { name: "server" }),
      { kind: "dns", type: "TXT", name: "shop.example", rule: "present" },
    ]);
  });

  it("keeps a text that held several lines on one, where it is still found", () => {
    const expectations: OutsideExpectation[] = [
      { kind: "page", path: "/", status: 200, contains: ["Welcome\n  to Shop"], lacks: [] },
    ];
    expect(kept(draftOf(site({ expectations }))).expectations).toEqual([
      { kind: "page", path: "/", status: 200, contains: ["Welcome to Shop"], lacks: [] },
    ]);
  });
});

describe("what is ready to use", () => {
  it("fills in the security headers and the versions, on the first page", () => {
    const security = withPreset(newDraft(), presetOf("security", "") ?? []);
    expect(security.records).toEqual([]);
    expect(security.headers.map(({ name, rule, value, paths }) => [name, rule, value, paths])).toEqual([
      ["strict-transport-security", "contains", "max-age", "/"],
      ["x-content-type-options", "contains", "nosniff", "/"],
      ["x-frame-options", "present", "", "/"],
      ["referrer-policy", "present", "", "/"],
      ["content-security-policy", "present", "", "/"],
    ]);

    const versions = withPreset(newDraft(), presetOf("versions", "") ?? []);
    expect(versions.headers.map(({ name, rule, plain, paths }) => [name, rule, plain, paths])).toEqual([
      ["server", "no_version", false, "/"],
      ["x-powered-by", "no_version", false, "/"],
      ["server", "no_version", true, "/"],
    ]);
  });

  it("looks at the records of the domain, whatever the site is called", () => {
    const names = (host: string) =>
      withPreset(newDraft(), presetOf("records", host) ?? []).records.map(
        ({ type, name, rule, value }) => `${type} ${name} ${rule} ${value}`,
      );
    expect(names(" WWW.shop.example ")).toEqual([
      "TXT shop.example contains v=spf1",
      "TXT _dmarc.shop.example contains v=DMARC1",
      "CAA shop.example present ",
    ]);
    expect(names("cart.shop.example")[0]).toBe("TXT cart.shop.example contains v=spf1");
    expect(presetOf("records", "")).toBeNull();
    expect(presetOf("records", "https://www.shop.example/")).toBeNull();
  });

  it("only adds what isn't expected yet, under what was there", () => {
    const preset = presetOf("versions", "") ?? [];
    const mine = { ...newHeader(), name: "Server", rule: "no_version" as const, paths: "/cart\n/" };
    const { headers } = withPreset(draft({ headers: [mine] }), preset);
    expect(headers.map(({ name, plain }) => [name, plain])).toEqual([
      ["Server", false],
      ["x-powered-by", false],
      ["server", true],
    ]);
    expect(missingFrom(draft({ headers }), preset)).toEqual([]);
  });
});

describe("what is wrong with a form", () => {
  it("is nothing when it can be sent", () => {
    expect(problemsOf(draft(), t)).toEqual({});
    expect(problemsOf(draftOf(site()), t)).toEqual({});
  });

  it("is said on each field of the site", () => {
    expect(
      problemsOf(
        draft({
          host: "https://www.shop.example",
          name: " ",
          reference: "x".repeat(121),
          witness: "health",
          schedule: "*/5 * * * *",
        }),
        t,
      ),
    ).toEqual({
      host: "errors.host",
      name: "errors.name",
      reference: "errors.reference",
      witness: "errors.path",
      schedule: "errors.schedule",
    });
  });

  it("is said in the row it is in", () => {
    const page = { ...newPage(), path: "about", status: "42", contains: "x".repeat(201), lacks: "a" };
    const redirect = { ...newRedirect(), path: "/old", to: "new" };
    const named = { ...newHeader(), name: "x frame", rule: "contains" as const, paths: "/\n/a b" };
    const nowhere = { ...newHeader(), name: "server", paths: " " };
    const record = { ...newRecord(), name: "shop", rule: "lacks" as const };
    const problems = problemsOf(
      draft({
        closed: "/admin\nprivate",
        pages: [newPage(), page],
        redirects: [redirect],
        headers: [named, nowhere],
        certificate: true,
        days: "120",
        records: [record],
      }),
      t,
    );
    expect(problems).toEqual({
      closed: "errors.line private, errors.path",
      [`pages.${page.key}.path`]: "errors.path",
      [`pages.${page.key}.status`]: "errors.status",
      [`pages.${page.key}.contains`]: "errors.texts",
      [`redirects.${redirect.key}.to`]: "errors.to",
      [`headers.${named.key}.name`]: "errors.headerName",
      [`headers.${named.key}.value`]: "errors.value",
      [`headers.${named.key}.paths`]: "errors.line /a b, errors.path",
      [`headers.${nowhere.key}.paths`]: "errors.path",
      days: "errors.days",
      [`records.${record.key}.name`]: "errors.recordName",
      [`records.${record.key}.value`]: "errors.value",
    });
  });

  it("is said of what is expected twice, where it comes again", () => {
    const again = { ...newHeader(), name: "server", paths: "/cart\n/" };
    const record = { ...newRecord(), name: "shop.example" };
    const page = { ...newPage(), path: "/" };
    const redirect = { ...newRedirect(), path: "/old", to: "/new" };
    const twin = <R extends { key: string }>(row: R): R => ({ ...row, key: `${row.key}-twin` });
    expect(
      problemsOf(
        draft({
          closed: "/admin\n/private\n/admin",
          pages: [page, twin(page)],
          redirects: [redirect, twin(redirect)],
          headers: [{ ...newHeader(), name: "server" }, again],
          records: [record, twin(record)],
        }),
        t,
      ),
    ).toEqual({
      closed: "errors.line /admin, errors.twice",
      [`pages.${page.key}-twin.path`]: "errors.twice",
      [`redirects.${redirect.key}-twin.path`]: "errors.twice",
      [`headers.${again.key}.paths`]: "errors.line /, errors.twice",
      [`records.${record.key}-twin.name`]: "errors.twice",
    });
  });

  it("is said of all of it together when nothing is expected, or too much", () => {
    expect(problemsOf(draft({ closed: "" }), t)).toEqual({ expectations: "errors.none" });
    const closed = Array.from({ length: MAX_OUTSIDE_EXPECTATIONS + 1 }, (_, n) => `/page-${n}`).join("\n");
    expect(problemsOf(draft({ closed }), t)).toEqual({
      expectations: `errors.tooMany ${MAX_OUTSIDE_EXPECTATIONS + 1}, ${MAX_OUTSIDE_EXPECTATIONS}`,
    });
  });
});

describe("what the panel refuses a form for", () => {
  it("is said where the form has it, by the place it had in what was sent", () => {
    const page = { ...newPage(), path: "/" };
    const row = { ...newHeader(), name: "server", paths: "/\n/cart" };
    const sent = draft({ closed: "/admin", pages: [newPage(), page], headers: [row], certificate: true });
    expect(expectationsOf(sent)).toHaveLength(5);
    expect(
      refusalsOf(
        sent,
        {
          name: "Another site has this name",
          project: "No such project",
          host: "New versions of www.shop.example are put online from here",
          "expectations.0.path": "Must start with /",
          "expectations.1.contains.2": "This is too long",
          "expectations.3.path": "Write it as a browser asks for it",
          "expectations.4.days": "At most 90 days",
          "expectations.3": "This is expected twice",
        },
        t,
      ),
    ).toEqual({
      name: "errors.nameTaken",
      project: "errors.project",
      host: "errors.hostKept",
      closed: "errors.line /admin, errors.path",
      [`pages.${page.key}.contains`]: "errors.texts",
      [`headers.${row.key}.paths`]: "errors.line /cart, errors.path",
      days: "errors.days",
    });
  });

  it("is in the panel's words when the form has none for it", () => {
    expect(refusalsOf(draft(), { "expectations.0.colour": "Unknown colour" }, t)).toEqual({
      closed: "Unknown colour",
    });
    expect(["name", "expectations", "expectations.3.path"].every(hasPlace)).toBe(true);
    expect(["expectation", "colour"].some(hasPlace)).toBe(false);
  });

  it("goes once somebody changes that part of the form", () => {
    const sent = draft({ headers: [{ ...newHeader(), name: "server" }] });
    const at = `headers.${sent.headers[0]?.key}.name`;
    const refused = { draft: sent, problems: { name: "taken", closed: "twice", [at]: "wrong" } };
    expect(stillRefused(refused, sent)).toEqual(refused.problems);
    expect(stillRefused(refused, { ...sent, name: "Other" })).toEqual({ closed: "twice", [at]: "wrong" });
    expect(stillRefused(refused, { ...sent, headers: [...sent.headers, newHeader()] })).toEqual({
      name: "taken",
      closed: "twice",
    });
  });
});
