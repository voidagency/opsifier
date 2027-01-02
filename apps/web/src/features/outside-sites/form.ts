import {
  domainHost,
  MAX_OUTSIDE_EXPECTATIONS,
  type OutsideExpectation,
  type OutsideExpectationInput,
  type OutsideExpectationKind,
  type OutsideHeaderRule,
  type OutsideRecordRule,
  type OutsideRecordType,
  type OutsideSite,
  outsideExpectation,
  outsideExpectationKey,
  type SaveOutsideSiteRequest,
  saveOutsideSiteRequest,
} from "@opsifier/contract";
import type { TFunction } from "i18next";

interface Row {
  /** Tells the rows of a block apart while others come and go. */
  key: string;
}

export interface PageRow extends Row {
  path: string;
  status: string;
  /** One text on each line. */
  contains: string;
  lacks: string;
}

export interface RedirectRow extends Row {
  path: string;
  to: string;
}

export interface HeaderRow extends Row {
  name: string;
  rule: OutsideHeaderRule;
  value: string;
  plain: boolean;
  /** Where it is looked at: one address on each line. */
  paths: string;
}

export interface RecordRow extends Row {
  type: OutsideRecordType;
  name: string;
  rule: OutsideRecordRule;
  value: string;
}

/** What is expected of a site, as its form holds it. */
export interface Blocks {
  /** One address on each line. */
  closed: string;
  pages: PageRow[];
  redirects: RedirectRow[];
  headers: HeaderRow[];
  https: boolean;
  certificate: boolean;
  days: string;
  records: RecordRow[];
}

/** A site as its form holds it. What it goes without is blank. */
export interface SiteDraft extends Blocks, Record<string, unknown> {
  host: string;
  name: string;
  project: string;
  reference: string;
  witness: string;
  schedule: string;
  notify: boolean;
}

const NEW_STATUS = "200";
const NEW_DAYS = "14";

let made = 0;
export function newKey(): string {
  made += 1;
  return `row-${made}`;
}

export const newPage = (): PageRow => ({
  key: newKey(),
  path: "",
  status: NEW_STATUS,
  contains: "",
  lacks: "",
});
export const newRedirect = (): RedirectRow => ({ key: newKey(), path: "", to: "" });
export const newHeader = (): HeaderRow => ({
  key: newKey(),
  name: "",
  rule: "present",
  value: "",
  plain: false,
  paths: "/",
});
export const newRecord = (): RecordRow => ({
  key: newKey(),
  type: "TXT",
  name: "",
  rule: "present",
  value: "",
});

export const newDraft = (): SiteDraft => ({
  host: "",
  name: "",
  project: "",
  reference: "",
  witness: "/",
  schedule: "",
  notify: true,
  ...blocksOf([]),
});

const linesOf = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

const blank = (...texts: readonly string[]): boolean => texts.every((text) => text.trim() === "");
const untouched = (text: string, first: string): boolean => blank(text) || text.trim() === first;

/** Whether a rule looks for a text. The others compare nothing. */
export const looksForText = (rule: OutsideHeaderRule): boolean => rule === "contains" || rule === "lacks";

/** The text a row looks for. One typed before its rule was changed no longer counts. */
const textOf = ({ rule, value }: Pick<HeaderRow, "rule" | "value">): { value?: string } =>
  looksForText(rule) ? { value } : {};

const isPage = ({ path, status, contains, lacks }: PageRow): boolean =>
  !blank(path, contains, lacks) || !untouched(status, NEW_STATUS);
const isRedirect = ({ path, to }: RedirectRow): boolean => !blank(path, to);
const isHeader = (row: HeaderRow): boolean =>
  !blank(row.name, textOf(row).value ?? "") || !untouched(row.paths, "/");
const isRecord = (row: RecordRow): boolean => !blank(row.name, textOf(row).value ?? "");

/** An expectation as it would be sent, and where in the form it was written. */
export interface Written {
  expectation: OutsideExpectationInput;
  /** The block, and in one that has rows, the row. */
  at: string;
  /** The address it is about, where several are written together. */
  line?: string;
}

const written = (at: string, expectation: OutsideExpectationInput, line?: string): Written => ({
  expectation,
  at,
  line,
});

/** What a form expects, block after block. The rows nobody wrote in are left out. */
export function expectationsOf(draft: Blocks): Written[] {
  const { closed, pages, redirects, headers, https, certificate, days, records } = draft;
  return [
    ...linesOf(closed).map((path) => written("closed", { kind: "closed", path }, path)),
    ...pages.filter(isPage).map(({ key, path, status, contains, lacks }) =>
      written(`pages.${key}`, {
        kind: "page",
        path,
        status: Number(status),
        contains: linesOf(contains),
        lacks: linesOf(lacks),
      }),
    ),
    ...redirects
      .filter(isRedirect)
      .map(({ key, path, to }) => written(`redirects.${key}`, { kind: "redirect", path, to })),
    ...headers.filter(isHeader).flatMap((row) => {
      const { key, name, rule, plain, paths } = row;
      const lines = linesOf(paths);
      // Without an address it is sent all the same: that is a mistake to point out, not a row to forget.
      return (lines.length === 0 ? [""] : lines).map((path) =>
        written(`headers.${key}`, { kind: "header", path, name, rule, ...textOf(row), plain }, path),
      );
    }),
    ...(https ? [written("https", { kind: "https_only" })] : []),
    ...(certificate ? [written("days", { kind: "certificate", days: Number(days) })] : []),
    ...records.filter(isRecord).map((row) => {
      const { key, type, name, rule } = row;
      return written(`records.${key}`, { kind: "dns", type, name, rule, ...textOf(row) });
    }),
  ];
}

const only = <K extends OutsideExpectationKind>(expectations: readonly OutsideExpectation[], kind: K) =>
  expectations.filter((one): one is Extract<OutsideExpectation, { kind: K }> => one.kind === kind);

/** A reading takes any run of spaces for one, so a text on several lines is the same on a single one. */
const textLines = (texts: readonly string[]): string =>
  texts.map((text) => text.replace(/\s+/g, " ")).join("\n");

export function blocksOf(expectations: readonly OutsideExpectation[]): Blocks {
  const headers = new Map<string, HeaderRow>();
  for (const { path, name, rule, value = "", plain } of only(expectations, "header")) {
    // The same expected of several addresses is one row.
    const same = JSON.stringify([name, rule, value, plain]);
    const row = headers.get(same);
    headers.set(
      same,
      row === undefined
        ? { key: newKey(), name, rule, value, plain, paths: path }
        : { ...row, paths: `${row.paths}\n${path}` },
    );
  }
  const [certificate] = only(expectations, "certificate");
  return {
    closed: only(expectations, "closed")
      .map(({ path }) => path)
      .join("\n"),
    pages: only(expectations, "page").map(({ path, status, contains, lacks }) => ({
      key: newKey(),
      path,
      status: String(status),
      contains: textLines(contains),
      lacks: textLines(lacks),
    })),
    redirects: only(expectations, "redirect").map(({ path, to }) => ({ key: newKey(), path, to })),
    headers: [...headers.values()],
    https: only(expectations, "https_only").length > 0,
    certificate: certificate !== undefined,
    days: String(certificate?.days ?? NEW_DAYS),
    records: only(expectations, "dns").map(({ type, name, rule, value = "" }) => ({
      key: newKey(),
      type,
      name,
      rule,
      value,
    })),
  };
}

export const draftOf = (site: OutsideSite): SiteDraft => ({
  host: site.host,
  name: site.name,
  project: site.project ?? "",
  reference: site.reference ?? "",
  witness: site.witness,
  schedule: site.schedule ?? "",
  notify: site.notify,
  ...blocksOf(site.expectations),
});

const blankIsNull = (value: string): string | null => (blank(value) ? null : value.trim());

export const requestOf = (draft: SiteDraft): SaveOutsideSiteRequest => ({
  host: draft.host,
  name: draft.name,
  project: blankIsNull(draft.project),
  reference: blankIsNull(draft.reference),
  witness: draft.witness,
  schedule: blankIsNull(draft.schedule),
  notify: draft.notify,
  expectations: expectationsOf(draft).map(({ expectation }) => expectation),
});

export type PresetName = "security" | "versions" | "records";

const headerOfHome = (
  name: string,
  rule: OutsideHeaderRule,
  more: { value?: string; plain?: boolean } = {},
): OutsideExpectation => ({ kind: "header", path: "/", name, rule, plain: false, ...more });

/** What a preset expects, or null while the address of the site doesn't say whose records to look at. */
export function presetOf(name: PresetName, host: string): OutsideExpectation[] | null {
  switch (name) {
    case "security":
      return [
        headerOfHome("strict-transport-security", "contains", { value: "max-age" }),
        headerOfHome("x-content-type-options", "contains", { value: "nosniff" }),
        headerOfHome("x-frame-options", "present"),
        headerOfHome("referrer-policy", "present"),
        headerOfHome("content-security-policy", "present"),
      ];
    case "versions":
      return [
        headerOfHome("server", "no_version"),
        headerOfHome("x-powered-by", "no_version"),
        headerOfHome("server", "no_version", { plain: true }),
      ];
    case "records": {
      const domain = domainHost.safeParse(host).data?.replace(/^www\./, "");
      return domain === undefined
        ? null
        : [
            { kind: "dns", type: "TXT", name: domain, rule: "contains", value: "v=spf1" },
            { kind: "dns", type: "TXT", name: `_dmarc.${domain}`, rule: "contains", value: "v=DMARC1" },
            { kind: "dns", type: "CAA", name: domain, rule: "present" },
          ];
    }
  }
}

/** What of a preset the form doesn't expect yet. */
export function missingFrom(draft: Blocks, preset: readonly OutsideExpectation[]): OutsideExpectation[] {
  const there = new Set(
    expectationsOf(draft).flatMap(({ expectation }) => {
      const { data } = outsideExpectation.safeParse(expectation);
      return data === undefined ? [] : [outsideExpectationKey(data)];
    }),
  );
  return preset.filter((one) => !there.has(outsideExpectationKey(one)));
}

/** The rows of a form once a preset has added its own under those that were there. */
export function withPreset(
  draft: Blocks,
  preset: readonly OutsideExpectation[],
): Pick<Blocks, "headers" | "records"> {
  const { headers, records } = blocksOf(missingFrom(draft, preset));
  return { headers: [...draft.headers, ...headers], records: [...draft.records, ...records] };
}

/**
 * What is wrong with a form, in the reader's language, by the place that shows it: `host`, `closed`, or
 * `pages.<key>.status` in a row. `expectations` is for all of them together.
 */
export type DraftProblems = Readonly<Record<string, string>>;

type Fields = Readonly<Record<string, string>>;

/** The sentence for each field of the site itself. */
const SITE_WORDS: Fields = {
  host: "errors.host",
  name: "errors.name",
  project: "errors.project",
  reference: "errors.reference",
  witness: "errors.path",
  schedule: "errors.schedule",
};

/** The same once the contract has nothing against them: what only the panel can know. */
const PANEL_WORDS: Fields = { ...SITE_WORDS, host: "errors.hostKept", name: "errors.nameTaken" };

/** The sentence for each part of an expectation. */
const EXPECTATION_WORDS: Fields = {
  twice: "errors.twice",
  path: "errors.path",
  to: "errors.to",
  status: "errors.status",
  contains: "errors.texts",
  lacks: "errors.texts",
  headerName: "errors.headerName",
  dnsName: "errors.recordName",
  value: "errors.value",
  days: "errors.days",
};

/** Where the form shows what is wrong with a part of an expectation, or with all of it. */
function placeOf({ at, expectation: { kind } }: Written, part: string | undefined): string {
  if (!at.includes(".")) {
    return at;
  }
  if (kind === "header" && (part === undefined || part === "path")) {
    return `${at}.paths`;
  }
  return `${at}.${part ?? (kind === "dns" ? "name" : "path")}`;
}

/** Where the form shows a problem with an expectation, or with the part of it that is named, and how it says it. */
export function problemWith(
  one: Written,
  part: string | undefined,
  message: string,
  t: TFunction,
): readonly [place: string, problem: string] {
  const word = EXPECTATION_WORDS[part === "name" ? `${one.expectation.kind}Name` : (part ?? "twice")];
  const problem = word === undefined ? message : t(word);
  // Among several addresses, the one it is about has to be told.
  const line = part === undefined || part === "path" ? one.line : undefined;
  return [placeOf(one, part), line ? t("errors.line", { line, problem }) : problem];
}

/**
 * Puts each problem where the form shows it. They come under the names the API has for them, such as
 * `expectations.3.path`, whether the contract found them here or the panel did.
 */
function inPlace(draft: SiteDraft, found: Fields, words: Fields, t: TFunction): DraftProblems {
  const all = expectationsOf(draft);
  const problems: Record<string, string> = {};
  for (const [field, message] of Object.entries(found)) {
    const say = (key: string | undefined) => (key === undefined ? message : t(key));
    const [first = "", index, part] = field.split(".");
    const one = all[Number(index)];
    if (first !== "expectations") {
      problems[first] ??= say(words[first]);
    } else if (one === undefined) {
      problems.expectations ??=
        all.length === 0
          ? t("errors.none")
          : t("errors.tooMany", { amount: all.length, max: MAX_OUTSIDE_EXPECTATIONS });
    } else {
      const [place, problem] = problemWith(one, part, message, t);
      problems[place] ??= problem;
    }
  }
  return problems;
}

/** What keeps a form from being sent. Empty when nothing does. */
export function problemsOf(draft: SiteDraft, t: TFunction): DraftProblems {
  const { error } = saveOutsideSiteRequest.safeParse(requestOf(draft));
  const found = (error?.issues ?? []).map(({ path, message }) => [path.join("."), message] as const);
  return inPlace(draft, Object.fromEntries(found), SITE_WORDS, t);
}

/** Whether the form has somewhere to show a problem with this field of the API. */
export const hasPlace = (field: string): boolean =>
  /^expectations(\.|$)/.test(field) || Object.hasOwn(SITE_WORDS, field);

/** What the panel refused a form for, by the `fields` of its answer. */
export const refusalsOf = (draft: SiteDraft, fields: Fields, t: TFunction): DraftProblems =>
  inPlace(draft, fields, PANEL_WORDS, t);

/** What of a refusal still stands: a problem goes once somebody changes the part of the form it is in. */
export function stillRefused<D extends Readonly<Record<string, unknown>>>(
  refused: { draft: D; problems: DraftProblems },
  draft: D,
): DraftProblems {
  const unchanged = ([place]: [string, string]) => {
    const [part = ""] = place.split(".");
    return refused.draft[part] === draft[part];
  };
  return Object.fromEntries(Object.entries(refused.problems).filter(unchanged));
}
