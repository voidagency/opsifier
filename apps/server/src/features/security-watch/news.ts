import { createHash } from "node:crypto";
import { VULNERABILITY_SEVERITIES, type VulnerabilitySeverity } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import type { NewsFinding } from "../../core/db/schema";
import { emitSummary, type SummaryPart } from "../notifications/service";
import { listProjects } from "../projects/repo";
import { readPanelDomain } from "../server/panel-host";
import { exceptionKey, type FoundVulnerability } from "./keys";
import {
  deleteNews,
  deleteNewsBefore,
  exceptionsInForce,
  insertNews,
  listNews,
  type NewNews,
  type NewsRow,
  readToldFailures,
  saveToldFailures,
} from "./repo";

const MINUTE_MS = 60_000;
/** A night makes one message: nothing is told before this long has gone by with nothing to add. */
export const SETTLE_MS = 10 * MINUTE_MS;
/** What has found no quiet moment for this long is told as it stands. */
export const MAX_WAIT_MS = 6 * 60 * MINUTE_MS;
/** A week, less the hours by which one night can end before another. */
export const REMIND_AFTER_MS = 6.5 * 24 * 60 * MINUTE_MS;
const REMINDER = "If it goes on, the next message about it is in a week.";
/** How long a node keeps what there is to tell for a panel that does not come for it. */
export const NODE_NEWS_KEPT_MS = 60 * 24 * 60 * MINUTE_MS;
/** What can go on failing the same way, night after night. */
const FAILURES: ReadonlySet<NewsRow["kind"]> = new Set(["scan_failed", "check_failed", "missed"]);

/** How many of each a message names. The rest is counted. */
const NAMED = { found: 15, gone: 5, reasons: 5, services: 3, failed: 8, projects: 20 };
const REASON_LENGTH = 300;

export const toNews = (
  found: Omit<FoundVulnerability, "source" | "location" | "title" | "url">,
): NewsFinding => ({
  key: found.key,
  advisory: found.advisory,
  packageName: found.packageName,
  installedVersion: found.installedVersion,
  fixedVersion: found.fixedVersion,
  severity: found.severity,
});

/** Keeps something for the watch's next message. On a node, for its panel, which hears it from there. */
export function noteNews(deps: AppDeps, news: Omit<NewNews, "createdAt">): void {
  insertNews(deps.db, { ...news, createdAt: new Date(deps.now()) });
  if (deps.config.link !== null) {
    // Its panel may never come for it: nobody asked the watch to look at this server.
    deleteNewsBefore(deps.db, new Date(deps.now() - NODE_NEWS_KEPT_MS));
  }
}

/** Whether what waits is to be told now. It is `calm` when no survey runs, and none is about to. */
export function isTimeToTell(deps: AppDeps, news: readonly NewsRow[], calm: boolean): boolean {
  const [first] = news;
  const last = news.at(-1);
  const since = ({ createdAt }: NewsRow) => deps.now() - createdAt.getTime();
  return (
    first !== undefined &&
    last !== undefined &&
    (since(first) >= MAX_WAIT_MS || (calm && since(last) >= SETTLE_MS))
  );
}

export interface Telling {
  calm: boolean;
  /** What the exceptions made on other servers cover, by {@link exceptionKey}. */
  elsewhere?: ReadonlySet<string>;
}

/** Tells the channels all there is to say, in one message, once it is time to. */
export function tellNews(deps: AppDeps, { calm, elsewhere = new Set() }: Telling): void {
  const news = listNews(deps.db);
  const last = news.at(-1);
  if (last === undefined || !isTimeToTell(deps, news, calm)) {
    return;
  }
  const about = news.map(({ id, createdAt }) => `${id}@${createdAt.getTime()}`).join("\n");
  const { fresh, told } = withoutRepeats(
    stillTrue(deps, news, elsewhere),
    readToldFailures(deps.db),
    deps.now(),
  );
  const { customDomain } = readPanelDomain(deps.db);
  emitSummary(
    deps,
    {
      id: `watch:${createHash("sha256").update(about).digest("hex").slice(0, 24)}`,
      about: "Security watch",
      more:
        customDomain === null
          ? "The Security page of the panel has the details."
          : `Details: https://${customDomain}/security`,
    },
    summaryOf(fresh),
  );
  deps.db.transaction((tx) => {
    deleteNews(tx, last.id);
    saveToldFailures(tx, told, new Date(deps.now()));
  });
}

/**
 * A scan that fails each night, or a server that never has room for any, is told of once, then once a
 * week. One more that fails tells of them all, so that a message always has the whole of it.
 */
function withoutRepeats(
  news: readonly NewsRow[],
  before: Readonly<Record<string, number>>,
  now: number,
): { fresh: NewsRow[]; told: Record<string, number> } {
  const nameOf = ({ kind, place, projectName }: NewsRow) => `${kind} ${place ?? projectName}`;
  const told = Object.fromEntries(Object.entries(before).filter(([, at]) => now - at < REMIND_AFTER_MS));
  const unheard = new Set(news.filter((row) => told[nameOf(row)] === undefined).map(({ kind }) => kind));
  const fresh = news.filter(({ kind }) => !FAILURES.has(kind) || unheard.has(kind));
  for (const row of fresh) {
    if (FAILURES.has(row.kind)) {
      told[nameOf(row)] = now;
    }
  }
  return { fresh, told };
}

/** Without the projects removed meanwhile, nor what somebody has made an exception for since. */
function stillTrue(deps: AppDeps, news: readonly NewsRow[], elsewhere: ReadonlySet<string>): NewsRow[] {
  const projects = new Set(listProjects(deps.db).map(({ name }) => name));
  const excepted = new Set([
    ...elsewhere,
    ...exceptionsInForce(deps.db, new Date(deps.now())).map((row) =>
      exceptionKey(row.projectName, row.serviceName, row.key),
    ),
  ]);
  return news
    .filter(({ projectName }) => projects.has(projectName))
    .map((row) => {
      const service = row.place?.slice(row.projectName.length + 1) ?? "";
      const counts = ({ key }: NewsFinding) => !excepted.has(exceptionKey(row.projectName, service, key));
      return row.kind === "new" || row.kind === "counts_again"
        ? { ...row, findings: row.findings.filter(counts) }
        : row;
    });
}

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

function some(names: Iterable<string>, shown: number): string {
  const all = [...new Set(names)];
  const left = all.length - shown;
  return left <= 0 ? all.join(", ") : `${all.slice(0, shown).join(", ")} and ${left} more`;
}

/** The first of a list, and how many it leaves out. */
function listed(lines: readonly string[], shown: number): string[] {
  const left = lines.length - shown;
  return left <= 0 ? [...lines] : [...lines.slice(0, shown), `and ${left} more.`];
}

interface Located {
  project: string;
  place: string;
  finding: NewsFinding;
}

/**
 * What is new and what is gone since the last message. What came and went in between is neither, nor is
 * what a service still has in another version of the package: updated, but not far enough.
 */
function changes(news: readonly NewsRow[]): { found: Located[]; gone: Located[] } {
  const seen = new Map<string, Located & { first: NewsRow["kind"]; last: NewsRow["kind"] }>();
  for (const { kind, projectName: project, place: named, findings } of news) {
    const place = named ?? project;
    for (const finding of findings) {
      const id = JSON.stringify([place, finding.key]);
      seen.set(id, { project, place, finding, first: seen.get(id)?.first ?? kind, last: kind });
    }
  }
  const lasting = [...seen.values()].filter(({ first, last }) => first === last);
  const found = lasting.filter(({ last }) => last === "new");
  const gone = lasting.filter(({ last }) => last === "fixed");
  const about = ({ place, finding }: Located) => JSON.stringify([place, finding.advisory]);
  const without = (items: readonly Located[], others: readonly Located[]) => {
    const known = new Set(others.map(about));
    return items.filter((item) => !known.has(about(item)));
  };
  return { found: without(found, gone), gone: without(gone, found) };
}

interface Advisory {
  advisory: string;
  severity: VulnerabilitySeverity;
  packages: Set<string>;
  versions: Set<string>;
  fixes: Set<string>;
  places: Set<string>;
}

const rank = (severity: VulnerabilitySeverity): number => VULNERABILITY_SEVERITIES.indexOf(severity);

/**
 * The same flaw is in every image built on the same base: it is one thing to know, whatever the number
 * of services. The worst first, then those a fix exists for, then those that are in most places.
 */
function byAdvisory(located: readonly Located[]): Advisory[] {
  const known = new Map<string, Advisory>();
  for (const { place, finding } of located) {
    const { advisory, severity, packageName, installedVersion, fixedVersion } = finding;
    const entry = known.get(advisory) ?? {
      advisory,
      severity,
      packages: new Set(),
      versions: new Set(),
      fixes: new Set(),
      places: new Set(),
    };
    known.set(advisory, entry);
    entry.severity = rank(severity) < rank(entry.severity) ? severity : entry.severity;
    entry.packages.add(packageName);
    entry.versions.add(`${packageName} ${installedVersion}`.trim());
    entry.places.add(place);
    if (fixedVersion !== null) {
      entry.fixes.add(fixedVersion);
    }
  }
  return [...known.values()].sort(
    (a, b) =>
      rank(a.severity) - rank(b.severity) ||
      Math.min(b.fixes.size, 1) - Math.min(a.fixes.size, 1) ||
      b.places.size - a.places.size ||
      a.advisory.localeCompare(b.advisory),
  );
}

const packagesOf = ({ packages, versions }: Advisory): string =>
  some(versions.size === 1 ? versions : packages, 3);

/** Where they are, for a sentence: by name when it is one place. */
function whereabouts(located: readonly Located[]): string {
  const places = new Set(located.map(({ place }) => place));
  if (places.size === 1) {
    return ` in ${[...places].join()}`;
  }
  const projects = new Set(located.map(({ project }) => project));
  const kinds = [...places].some((place) => place.includes("@")) ? "services and branches" : "services";
  return `, in ${places.size} ${kinds} of ${plural(projects.size, "project", "projects")}`;
}

const nameOfOnly = (located: readonly Located[]): string =>
  new Set(located.map(({ place }) => place)).size === 1 ? whereabouts(located) : "";

function foundPart(located: readonly Located[]): SummaryPart {
  const list = byAdvisory(located);
  const what = plural(list.length, "new vulnerability", "new vulnerabilities");
  const counts = VULNERABILITY_SEVERITIES.flatMap((severity) => {
    const count = list.filter((item) => item.severity === severity).length;
    return count === 0 ? [] : [`${count} ${severity}`];
  });
  const fixable = list.filter(({ fixes }) => fixes.size > 0).length;
  const fix = fixable === 0 ? "" : ` A fix exists${fixable < list.length ? ` for ${fixable}` : ""}.`;
  const lines = list.map((item) => {
    const fixedIn = item.fixes.size === 0 ? "" : `, fixed in ${some(item.fixes, 2)}`;
    return `${item.severity} ${item.advisory}: ${packagesOf(item)}${fixedIn}\n  in ${some(item.places, NAMED.services)}`;
  });
  return {
    name: "vulnerabilityNew",
    headline: `${what}${nameOfOnly(located)}`,
    body: [`${what}${whereabouts(located)}: ${counts.join(", ")}.${fix}`, ...listed(lines, NAMED.found)].join(
      "\n",
    ),
  };
}

/** What an exception no longer covers, on a node: its panel hears of several at once. */
function againPart(rows: readonly NewsRow[]): SummaryPart {
  const located = rows.flatMap(({ projectName: project, place, findings }) =>
    findings.map((finding): Located => ({ project, place: place ?? project, finding })),
  );
  const list = byAdvisory(located);
  const lines = list.map(
    (item) =>
      `${item.severity} ${item.advisory}: ${packagesOf(item)}${
        item.fixes.size === 0 ? "" : `, fixed in ${some(item.fixes, 2)}`
      }, in ${some(item.places, NAMED.services)}`,
  );
  const [only] = list;
  return {
    name: "vulnerabilityNew",
    headline:
      list.length === 1 && only?.places.size === 1
        ? `${only.advisory} counts again in ${[...only.places].join()}: its exception ended`
        : `${plural(list.length, "vulnerability counts", "vulnerabilities count")} again: their exceptions ended`,
    body: listed(lines, NAMED.found).join("\n"),
  };
}

function gonePart(located: readonly Located[]): SummaryPart {
  const list = byAdvisory(located);
  const what = `${plural(list.length, "vulnerability", "vulnerabilities")} no longer found`;
  const lines = list.map(
    (item) =>
      `${item.severity} ${item.advisory}: ${packagesOf(item)}, in ${some(item.places, NAMED.services)}`,
  );
  return {
    name: "vulnerabilityFixed",
    headline: `${what}${nameOfOnly(located)}`,
    body: [`${what}${whereabouts(located)}:`, ...listed(lines, NAMED.gone)].join("\n"),
  };
}

/** Rows with the same reason, give or take its numbers: « memory is at 81% » and « at 82% » are one. */
function byReason(rows: readonly NewsRow[]): Array<{ reason: string; rows: NewsRow[] }> {
  const groups = new Map<string, { reason: string; rows: NewsRow[] }>();
  for (const row of rows) {
    const reason = (row.reason ?? "").trim().slice(0, REASON_LENGTH);
    const alike = `${row.windowDay ?? ""} ${reason.replace(/\d+/g, "#")}`;
    const group = groups.get(alike) ?? { reason, rows: [] };
    groups.set(alike, group);
    group.rows.push(row);
  }
  return [...groups.values()].sort((a, b) => b.rows.length - a.rows.length);
}

const placesOf = (rows: readonly NewsRow[]): string[] => [
  ...new Set(rows.map(({ place, projectName }) => place ?? projectName)),
];

function failedPart(name: SummaryPart["name"], what: string, rows: readonly NewsRow[]): SummaryPart {
  const headline = `${placesOf(rows).length} ${what}${placesOf(rows).length === 1 ? "" : "s"} failed`;
  const lines = byReason(rows).map(({ reason, rows: same }) =>
    [some(placesOf(same), NAMED.failed), reason].filter((part) => part !== "").join(": "),
  );
  return { name, headline, body: [`${headline}:`, ...listed(lines, NAMED.reasons), REMINDER].join("\n") };
}

/** « 3 projects », « 2 services »: a service when its project was looked at without it. */
function countOf(rows: readonly NewsRow[]): string {
  const services = placesOf(rows.filter(({ place }) => place !== null)).length;
  const projects = placesOf(rows.filter(({ place }) => place === null)).length;
  return [
    ...(projects === 0 ? [] : [plural(projects, "project", "projects")]),
    ...(services === 0 ? [] : [plural(services, "service", "services")]),
  ].join(" and ");
}

function missedPart(rows: readonly NewsRow[]): SummaryPart {
  const all = placesOf(rows);
  const lines = byReason(rows).map(({ reason, rows: same }) => {
    const names = placesOf(same);
    const day = same[0]?.windowDay;
    const were = names.length === 1 ? `${names.join()} was` : `${countOf(same)} were`;
    return [
      `${were} not surveyed${day == null ? "" : ` on ${day}`}. ${reason}`.trim(),
      ...(names.length === 1 ? [] : [`  ${some(names, NAMED.projects)}`]),
    ].join("\n");
  });
  return {
    name: "scheduleMissed",
    headline: `${all.length === 1 ? all.join() : countOf(rows)} not surveyed`,
    body: [...listed(lines, NAMED.reasons), REMINDER].join("\n"),
  };
}

/** What a stretch of the watch has to say, by kind of event, since a channel may ask for some only. */
export function summaryOf(news: readonly NewsRow[]): SummaryPart[] {
  const { found, gone } = changes(news.filter(({ kind }) => kind === "new" || kind === "fixed"));
  const of = (kind: NewsRow["kind"]) => news.filter((row) => row.kind === kind);
  return [
    ...(found.length === 0 ? [] : [foundPart(found)]),
    ...(of("counts_again").every(({ findings }) => findings.length === 0)
      ? []
      : [againPart(of("counts_again"))]),
    ...(gone.length === 0 ? [] : [gonePart(gone)]),
    ...(of("scan_failed").length === 0 ? [] : [failedPart("scanFailed", "image scan", of("scan_failed"))]),
    ...(of("check_failed").length === 0
      ? []
      : [failedPart("depsCheckFailed", "package check", of("check_failed"))]),
    ...(of("missed").length === 0 ? [] : [missedPart(of("missed"))]),
  ];
}
