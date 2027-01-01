import { describeOutsideFinding, type OutsideFinding } from "@opsifier/contract";
import type { OutsideTold } from "../../core/db/schema";
import type { SummaryPart } from "../notifications/service";

/** How many lines of each kind one message has. The page has them all. */
const LINES = 10;
/** A certificate that has been told of is worth a word again this close to its end. */
const LAST_DAYS = 3;
/** One reading that finds nothing out can be a bad moment. */
const BLIND_TWICE = 2;

export const NOTHING_TOLD: OutsideTold = { broken: {}, blind: 0 };

/** What makes it news again: that it broke, and for a certificate how near its end is. */
function markOf({ seen, params }: OutsideFinding): string {
  if (seen === "certificate_ends") {
    return Number(params.days) <= LAST_DAYS ? "last_days" : "ends_soon";
  }
  return seen === "certificate_ended" ? "ended" : "broken";
}

/**
 * Why nothing could be found out of its pages, when nothing could. What the DNS says is not the site's to answer, and
 * a certificate can be read of one that says nothing else. When that is what is wrong, it is told as such.
 */
function blindness(findings: readonly OutsideFinding[]): OutsideFinding | null {
  const pages = findings.filter(({ kind }) => kind !== "dns" && kind !== "certificate");
  const certificate = findings.find(({ kind }) => kind === "certificate");
  const [first] = pages.length > 0 ? pages : [certificate];
  if (first?.state !== "unmeasured" || !pages.every(({ state }) => state === "unmeasured")) {
    return null;
  }
  return first.seen === "site_certificate" && certificate?.state === "broken" ? null : first;
}

export interface News {
  /** Not as expected, and nobody was told. */
  broken: OutsideFinding[];
  /** As expected again, after somebody was told it wasn't. */
  back: OutsideFinding[];
  /** Why nothing can be found out, for the second time in a row. */
  blind: OutsideFinding | null;
  /** It can be read again, after somebody was told it couldn't. */
  sighted: boolean;
}

/**
 * What to tell after a reading, and what has then been told. What can't be measured is neither broken nor back:
 * it stays as it was last told. `seenBy` says that somebody asked for the reading, and has it on their screen: what
 * they see for the first time there is no news to them.
 */
export function newsOf(
  told: OutsideTold,
  findings: readonly OutsideFinding[],
  /** The keys of what was already measured, or looked at, before. */
  known: ReadonlySet<string>,
  seenBy: boolean,
): { news: News; told: OutsideTold } {
  const marks: Record<string, string> = {};
  const news: News = { broken: [], back: [], blind: null, sighted: false };
  for (const finding of findings) {
    const { key, state } = finding;
    const before = told.broken[key];
    if (state === "broken") {
      marks[key] = markOf(finding);
      if (before !== marks[key] && (known.has(key) || !seenBy)) {
        news.broken.push(finding);
      }
    } else if (before !== undefined && state === "unmeasured") {
      marks[key] = before;
    } else if (before !== undefined) {
      news.back.push(finding);
    }
  }
  const reason = blindness(findings);
  const blind = reason === null ? 0 : told.blind + 1;
  if (blind === BLIND_TWICE) {
    news.blind = reason;
  }
  news.sighted = blind === 0 && told.blind >= BLIND_TWICE;
  return { news, told: { broken: marks, blind } };
}

const lines = (findings: readonly OutsideFinding[]): string[] => {
  const said = findings.slice(0, LINES).map((finding) => `- ${describeOutsideFinding(finding, "en")}`);
  const more = findings.length - said.length;
  return more > 0 ? [...said, `- and ${more} more`] : said;
};

const things = (amount: number): string => (amount === 1 ? "1 thing is" : `${amount} things are`);

/** One part for each kind of event, so that a channel gets those it asked for. */
export function partsOf({ broken, back, blind, sighted }: News): SummaryPart[] {
  const isEnding = ({ seen }: OutsideFinding) => seen === "certificate_ends" || seen === "certificate_ended";
  const ending = broken.filter(isEnding);
  const other = broken.filter((finding) => !isEnding(finding));
  const headlines: string[] = [];
  const paragraphs: string[][] = [];
  if (blind !== null) {
    headlines.push("it can't be read");
    paragraphs.push(["Twice in a row, nothing could be found out:", ...lines([blind])]);
  }
  if (other.length > 0) {
    headlines.push(`${things(other.length)} not as expected`);
    paragraphs.push(["Not as expected:", ...lines(other)]);
  }
  if (back.length > 0) {
    headlines.push(`${things(back.length)} as expected again`);
    paragraphs.push(["As expected again:", ...lines(back)]);
  }
  if (sighted) {
    headlines.push("it can be read again");
    paragraphs.push(["It can be read again."]);
  }
  return [
    ...(headlines.length === 0
      ? []
      : [
          {
            name: "outsideSite" as const,
            headline: headlines.join(", "),
            body: paragraphs.map((paragraph) => paragraph.join("\n")).join("\n\n"),
          },
        ]),
    ...(ending.length === 0
      ? []
      : [
          {
            name: "certificateExpiring" as const,
            headline: "its certificate ends",
            body: lines(ending).join("\n"),
          },
        ]),
  ];
}
