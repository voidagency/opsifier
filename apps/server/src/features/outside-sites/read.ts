import { setTimeout as wait } from "node:timers/promises";
import {
  type OutsideExpectation,
  type OutsideFinding,
  type OutsideLook,
  type OutsideSeen,
  type OutsideState,
  outsideExpectationKey,
} from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import type { ResolvedDestination } from "../notifications/destinations";
import { type Answer, NoAnswer, network, type Reach, type Shown } from "./reach";

const DAY_MS = 86_400_000;

/** What is read of a page whose words matter, and of any other: enough to know a firewall's by its first lines. */
const PAGE_BYTES = 2 * 1024 * 1024;
const GLANCE_BYTES = 16 * 1024;
/** How far a visitor who is sent from one address to another is followed. */
const MAX_HOPS = 5;
/** After this many addresses in a row that say nothing, the site is taken not to want the panel any more. */
const MAX_SILENCES = 3;

export interface OutsideTarget {
  host: string;
  witness: string;
  expectations: readonly OutsideExpectation[];
}

export interface Pace {
  /** Between two questions: it is somebody else's server. */
  pauseMs: number;
  /** Before what is not as expected is looked at again. */
  againMs: number;
  /** For all of it. */
  limitMs: number;
}

const PACE: Pace = { pauseMs: 500, againMs: 20_000, limitMs: 5 * 60_000 };

type Params = OutsideFinding["params"];
type Said = readonly [state: OutsideState, seen: OutsideSeen, params?: Params];

/** What the site says in place of an answer, which holds for everything that was to be asked. */
class Unreadable extends Error {
  override readonly name = "Unreadable";
  constructor(readonly said: Said) {
    super("Nothing can be read of this site.");
  }
}

/** What came from the site, short and in one line. */
function short(text: string): string {
  const line = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/** A page that stands where the site should, to tell people from programs. */
const testsVisitors = ({ headers, body }: Answer): boolean =>
  headers["cf-mitigated"] === "challenge" ||
  headers["x-amzn-waf-action"] !== undefined ||
  /_Incapsula_Resource/.test(body);

/** The page some firewalls answer with in place of the site, as often as not with a 200. */
const isWall = ({ body }: Answer): boolean => /The requested URL was rejected\. Please consult/i.test(body);

const CHANGING = ["POST", "PUT", "PATCH", "DELETE"];

/** What an address says it takes besides a visit. */
function othersOf({ headers }: Answer): { methods?: string } {
  const taken = (headers.allow ?? "").toUpperCase().split(/[\s,]+/);
  const methods = CHANGING.filter((one) => taken.includes(one)).join(", ");
  return methods === "" ? {} : { methods };
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Where an answer sends the visitor, if it does. */
function targetOf({ status, headers }: Answer, from: URL): URL | null {
  const location = REDIRECTS.has(status) ? headers.location : undefined;
  return location === undefined ? null : URL.parse(location, from.href);
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/**
 * What a visitor reads of a page. What never ends in it goes to its end, as it does for a browser. That also has each
 * of them read once: a page made for it would otherwise be read again from every "<", which takes minutes.
 */
const textOf = (html: string): string =>
  html
    .replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[^>]*(?:>[\s\S]*?(?:<\/\1\s*>|$)|$)/gi, " ")
    .replace(/<(?=[a-z/!?])[^>]*(?:>|$)/gi, " ")
    .replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(\w{2,6}));/gi, (all, decimal, hex, name) => {
      const point = decimal === undefined ? Number.parseInt(hex, 16) : Number(decimal);
      return ENTITIES[name?.toLowerCase()] ?? (point <= 0x10ffff ? String.fromCodePoint(point) : all);
    });

/** Accents piled up on one letter are put in order one by one. No language has thirty, and a page could have a million. */
const ACCENTS = /\p{M}{31,}/gu;
const folded = (text: string): string =>
  text
    .replace(ACCENTS, (pile) => pile.slice(0, 30))
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .toLowerCase();

/** A digit that is not part of a name: `nginx/1.26` and `Name 10` give one away, `AmazonS3` doesn't. */
const VERSION = /(?:^|[^a-z\d])v?\d/i;

/** What a header holds, fit to be kept: a cookie's value is the visitor's own, and says nothing of the site. */
const headerShown = (name: string, value: string): string =>
  short(name === "set-cookie" ? value.replace(/(^|, )([^=;,\s]+)=[^;,]*/g, "$1$2=…") : value);

/** One look at a site: what it was asked, once each, and what its answers say of what is expected. */
class Visit {
  private readonly origin: string;
  private readonly answers = new Map<string, Answer | NoAnswer>();
  private asked = 0;
  private silences = 0;
  private shutOut = false;
  private to: readonly ResolvedDestination[] = [];
  private trust: string | undefined;

  constructor(
    private readonly site: OutsideTarget,
    private readonly now: number,
    private readonly reach: Reach,
    private readonly pauseMs: number,
    private readonly signal: AbortSignal,
  ) {
    this.origin = `https://${site.host}`;
  }

  /** What stands at the door: the name, the certificate, and whether the site opens at all. */
  async arrive(expectations: readonly OutsideExpectation[]): Promise<{ shown?: Shown; closed?: Said }> {
    if (!expectations.some(({ kind }) => kind !== "dns")) {
      return {};
    }
    let shown: Shown | undefined;
    try {
      this.to = await this.reach.addresses(this.site.host, this.signal);
      shown = await this.reach.certificate(new URL(this.origin), this.to, this.signal);
      if (!expectations.some(({ kind }) => kind !== "dns" && kind !== "certificate")) {
        return { shown };
      }
      if (shown.problem === "chain") {
        // Many browsers find the missing piece by themselves, so the site is up for most of its visitors.
        this.trust = shown.pem;
      } else if (shown.problem !== null) {
        return { shown, closed: ["unmeasured", "site_certificate"] };
      }
      const { witness } = this.site;
      const answer = await this.ask(this.at(witness));
      if (testsVisitors(answer) || isWall(answer)) {
        return { shown, closed: ["unmeasured", "robot_check", { path: witness }] };
      }
      return answer.status < 400
        ? { shown }
        : { shown, closed: ["unmeasured", "site_refuses", { witness, status: answer.status }] };
    } catch (error) {
      if (!(error instanceof NoAnswer)) {
        throw error;
      }
      const closed: Said =
        error.why === "certificate"
          ? ["unmeasured", "site_certificate"]
          : ["unmeasured", "site_down", { why: error.why }];
      return shown === undefined ? { closed } : { shown, closed };
    }
  }

  measure(expectation: OutsideExpectation, shown: Shown | undefined): Said | Promise<Said> {
    switch (expectation.kind) {
      case "page":
        return this.page(expectation);
      case "closed":
        return this.closed(expectation);
      case "redirect":
        return this.redirect(expectation);
      case "header":
        return this.header(expectation);
      case "https_only":
        return this.httpsOnly();
      case "certificate":
        return this.certificate(expectation, shown as Shown);
      case "dns":
        return this.dns(expectation);
    }
  }

  private at(path: string, plain = false): URL {
    return new URL(path, plain ? `http://${this.site.host}` : this.origin);
  }

  /** Still the site, with or without https. */
  private isSite(url: URL): boolean {
    return url.hostname === this.site.host && url.port === "" && /^https?:$/.test(url.protocol);
  }

  /** An address as a person would write it. What follows the `?` of somebody else's is none of ours. */
  private named(url: URL): string {
    return short(
      url.origin === this.origin
        ? url.pathname + url.search
        : `${url.origin}${url.pathname}${this.isSite(url) ? url.search : ""}`,
    );
  }

  /** The address an expectation is about, as its sentence has it. */
  placeOf(one: OutsideExpectation): string {
    if (!("path" in one)) {
      return this.site.witness;
    }
    return one.kind === "header" && one.plain ? this.at(one.path, true).href : one.path;
  }

  private bytesFor(url: URL): number {
    const words = this.site.expectations.some(
      (one) =>
        one.kind === "page" &&
        one.contains.length + one.lacks.length > 0 &&
        this.at(one.path).href === url.href,
    );
    return words ? PAGE_BYTES : GLANCE_BYTES;
  }

  private async ask(url: URL): Promise<Answer> {
    const known = this.answers.get(url.href);
    if (known instanceof NoAnswer) {
      throw known;
    }
    if (known !== undefined) {
      return known;
    }
    if (this.shutOut) {
      throw new Unreadable(["unmeasured", "shut_out"]);
    }
    if (this.asked > 0) {
      await wait(this.pauseMs, undefined, { signal: this.signal });
    }
    this.signal.throwIfAborted();
    this.asked += 1;
    try {
      const answer = await this.reach.get(
        url,
        { addresses: this.to, maxBytes: this.bytesFor(url), trust: this.trust },
        this.signal,
      );
      this.answers.set(url.href, answer);
      this.silences = 0;
      // Told that it asks too much, the panel asks nothing more.
      this.shutOut = answer.status === 429;
      return answer;
    } catch (error) {
      if (error instanceof NoAnswer) {
        this.answers.set(url.href, error);
        // Many sites have nothing on their other port.
        this.silences += url.protocol === "https:" ? 1 : 0;
        this.shutOut = this.silences >= MAX_SILENCES;
      }
      throw error;
    }
  }

  /** What the site itself answers, and nothing that stands in its way. */
  private async answerOf(url: URL, path: string): Promise<Answer> {
    const answer = await this.ask(url);
    if (answer.status === 429) {
      throw new Unreadable(["unmeasured", "shut_out"]);
    }
    if (testsVisitors(answer)) {
      throw new Unreadable(["unmeasured", "robot_check", { path }]);
    }
    return answer;
  }

  private async page(one: Extract<OutsideExpectation, { kind: "page" }>): Promise<Said> {
    const { path, status: expected, contains, lacks } = one;
    const url = this.at(path);
    const answer = await this.answerOf(url, path);
    if (isWall(answer)) {
      return ["unmeasured", "robot_check", { path }];
    }
    if (answer.status !== expected) {
      const to = targetOf(answer, url);
      const params = { path, status: answer.status, expected };
      return ["broken", "other_status", to === null ? params : { ...params, to: this.named(to) }];
    }
    const written = [folded(answer.body), folded(textOf(answer.body))];
    const says = (text: string) => written.some((all) => all.includes(folded(text)));
    const found = lacks.find(says);
    if (found !== undefined) {
      return ["broken", "text_found", { path, text: found }];
    }
    const missing = contains.find((text) => !says(text));
    if (missing !== undefined) {
      return [
        answer.cut ? "unmeasured" : "broken",
        answer.cut ? "too_large" : "text_missing",
        { path, text: missing },
      ];
    }
    const [unsure] = lacks;
    return answer.cut && unsure !== undefined
      ? ["unmeasured", "too_large", { path, text: unsure }]
      : ["held", "answers", { path, status: answer.status }];
  }

  private async closed({ path }: { path: string }): Promise<Said> {
    let url = this.at(path);
    for (let hop = 0; hop <= MAX_HOPS; hop += 1) {
      const answer = await this.answerOf(url, path);
      const { status } = answer;
      if (isWall(answer)) {
        return ["held", "walled", { path }];
      }
      const next = targetOf(answer, url);
      if (next !== null) {
        if (!this.isSite(next)) {
          return ["unmeasured", "leaves_site", { path, to: this.named(next) }];
        }
        url = next;
      } else if (status >= 200 && status < 300) {
        return hop === 0
          ? ["broken", "open", { path, status }]
          : ["broken", "open_elsewhere", { path, to: this.named(url), status }];
      } else if (status >= 500 || status === 408 || status === 425) {
        return ["unmeasured", "server_error", { path, status }];
      } else if (status === 405) {
        // Nothing for a visit, and still there for whoever sends it something, which may be what had to go.
        const at = hop === 0 ? path : this.named(url);
        return ["broken", "other_request", { path: at, status, ...othersOf(answer) }];
      } else {
        return ["held", "closed", { path, status }];
      }
    }
    return ["unmeasured", "too_many_hops", { path }];
  }

  private async redirect({ path, to: expected }: { path: string; to: string }): Promise<Said> {
    const wanted = new URL(expected, this.origin);
    const isWanted = (url: URL) =>
      url.origin === wanted.origin &&
      url.pathname === wanted.pathname &&
      (wanted.search === "" || url.search === wanted.search);
    let url = this.at(path);
    for (let hop = 0; hop <= MAX_HOPS; hop += 1) {
      const answer = await this.answerOf(url, path);
      const next = targetOf(answer, url);
      if (next === null) {
        return hop === 0
          ? ["broken", "goes_nowhere", { path, status: answer.status, expected }]
          : ["broken", "goes_elsewhere", { path, to: this.named(url), expected }];
      }
      if (isWanted(next)) {
        return ["held", "goes", { path, to: this.named(next) }];
      }
      if (!this.isSite(next)) {
        return ["broken", "goes_elsewhere", { path, to: this.named(next), expected }];
      }
      url = next;
    }
    return ["broken", "goes_elsewhere", { path, to: this.named(url), expected }];
  }

  private async header(one: Extract<OutsideExpectation, { kind: "header" }>): Promise<Said> {
    const { name, rule, value: expected = "" } = one;
    const path = this.placeOf(one);
    const value = (await this.answerOf(this.at(one.path, one.plain), path)).headers[name];
    const params = { path, name, value: headerShown(name, value ?? "") };
    const has = value?.toLowerCase().includes(expected.toLowerCase()) ?? false;
    switch (rule) {
      case "present":
        return (value ?? "").trim() === ""
          ? ["broken", "header_missing", params]
          : ["held", "header_fits", params];
      case "absent":
        return value === undefined ? ["held", "header_fits", params] : ["broken", "header_found", params];
      case "contains":
        if (value === undefined) {
          return ["broken", "header_missing", params];
        }
        return has
          ? ["held", "header_fits", params]
          : ["broken", "header_differs", { ...params, rule, expected }];
      case "lacks":
        return has
          ? ["broken", "header_differs", { ...params, rule, expected }]
          : ["held", "header_fits", params];
      case "no_version":
        return VERSION.test(value ?? "")
          ? ["broken", "header_version", params]
          : ["held", "header_fits", params];
    }
  }

  private async httpsOnly(): Promise<Said> {
    let url = this.at(this.site.witness, true);
    for (let hop = 0; hop <= MAX_HOPS; hop += 1) {
      let answer: Answer;
      try {
        answer = await this.answerOf(url, url.href);
      } catch (error) {
        // The site was there a moment ago, with https: here, nobody is.
        if (error instanceof NoAnswer) {
          return ["held", "no_http"];
        }
        throw error;
      }
      const { status } = answer;
      const next = targetOf(answer, url);
      if (next?.protocol === "https:") {
        return ["held", "to_https"];
      }
      if (next !== null) {
        if (!this.isSite(next)) {
          return ["broken", "to_http", { to: this.named(next) }];
        }
        url = next;
      } else if (status >= 500) {
        return ["unmeasured", "server_error", { path: url.href, status }];
      } else if (status >= 400 || isWall(answer)) {
        return ["held", "http_refused", { status }];
      } else {
        return ["broken", "stays_on_http", { status }];
      }
    }
    return ["unmeasured", "too_many_hops", { path: url.href }];
  }

  private certificate({ days: least }: { days: number }, shown: Shown): Said {
    const end = new Date(shown.end).toISOString();
    const issuer = short(shown.issuer);
    switch (shown.problem) {
      case "ended":
        return ["broken", "certificate_ended", { end }];
      case "too_early":
        return ["broken", "certificate_too_early", { start: new Date(shown.start).toISOString() }];
      case "other_name":
        return [
          "broken",
          "certificate_other_name",
          { names: short(shown.names.slice(0, 3).join(", ") || "?") },
        ];
      case "untrusted":
        return ["broken", "certificate_untrusted", { issuer }];
      case "chain":
        return ["broken", "certificate_chain"];
      case null: {
        const days = Math.floor((shown.end - this.now) / DAY_MS);
        return days < least
          ? ["broken", "certificate_ends", { days, end }]
          : ["held", "certificate_valid", { days, end, issuer }];
      }
    }
  }

  private async dns(one: Extract<OutsideExpectation, { kind: "dns" }>): Promise<Said> {
    const { type, name, rule, value: expected = "" } = one;
    const found = await this.reach.records(type, name, this.signal);
    if (found === null) {
      return ["unmeasured", "dns_silent", { type, name }];
    }
    const has = found.some((record) => record.toLowerCase().includes(expected.toLowerCase()));
    const params = { type, name, value: short(found.join(" · ")) };
    if (rule === "absent" ? found.length === 0 : rule === "lacks" ? !has : has) {
      return ["held", "record_fits", params];
    }
    if (found.length === 0) {
      return ["broken", "record_missing", params];
    }
    return rule === "absent"
      ? ["broken", "record_found", params]
      : ["broken", "record_differs", { ...params, rule, expected }];
  }
}

/** One pass over some of what is expected. What the clock leaves no time for is said to be so. */
async function pass(
  visit: Visit,
  expectations: readonly OutsideExpectation[],
  limit: AbortSignal,
  signal: AbortSignal,
): Promise<Map<OutsideExpectation, Said>> {
  const said = new Map<OutsideExpectation, Said>();
  const told = async (work: () => Said | Promise<Said>, one: OutsideExpectation): Promise<Said> => {
    try {
      return await work();
    } catch (error) {
      signal.throwIfAborted();
      if (limit.aborted) {
        return ["unmeasured", "out_of_time"];
      }
      if (error instanceof Unreadable) {
        return error.said;
      }
      if (error instanceof NoAnswer) {
        return error.why === "certificate"
          ? ["unmeasured", "site_certificate"]
          : ["unmeasured", "no_answer", { path: visit.placeOf(one), why: error.why }];
      }
      throw error;
    }
  };
  let door: Awaited<ReturnType<Visit["arrive"]>> = {};
  for (const [index, one] of expectations.entries()) {
    said.set(
      one,
      await told(async () => {
        limit.throwIfAborted();
        if (index === 0) {
          door = await visit.arrive(expectations);
        }
        const { shown, closed } = door;
        const atDoor = one.kind === "dns" || (one.kind === "certificate" && shown !== undefined);
        return closed !== undefined && !atDoor ? closed : visit.measure(one, shown);
      }, one),
    );
  }
  return said;
}

/**
 * Looks at a site from outside, and says of each thing expected whether it holds. What doesn't is looked at a
 * second time before it is said. Nothing is written down here, and nothing is changed over there.
 */
export async function readSite(
  { now }: Pick<AppDeps, "now">,
  site: OutsideTarget,
  signal: AbortSignal,
  { reach = network, ...given }: Partial<Pace> & { reach?: Reach } = {},
): Promise<OutsideLook> {
  const pace = { ...PACE, ...given };
  const at = now();
  const limit = AbortSignal.timeout(pace.limitMs);
  const both = AbortSignal.any([signal, limit]);
  const look = (expectations: readonly OutsideExpectation[]) =>
    pass(new Visit(site, at, reach, pace.pauseMs, both), expectations, limit, signal);

  const said = await look(site.expectations);
  const doubtful = site.expectations.filter((one) => said.get(one)?.[0] !== "held");
  if (doubtful.length > 0 && !limit.aborted) {
    await wait(pace.againMs, undefined, { signal: both }).catch(() => signal.throwIfAborted());
    if (!limit.aborted) {
      for (const [one, second] of await look(doubtful)) {
        const first = said.get(one) as Said;
        // An address that opened once is open, whichever of the site's servers answers next. For anything else the
        // second look decides, unless it could not see.
        const stands = first[0] === "broken" && (one.kind === "closed" || second[0] === "unmeasured");
        said.set(one, stands ? first : second);
      }
    }
  }

  const findings = site.expectations.map((one): OutsideFinding => {
    const [state, seen, params = {}] = said.get(one) as Said;
    return { key: outsideExpectationKey(one), kind: one.kind, state, seen, params };
  });
  return {
    at: new Date(at).toISOString(),
    complete: findings.every(({ state }) => state !== "unmeasured"),
    findings,
  };
}
