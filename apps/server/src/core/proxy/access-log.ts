/**
 * How the proxy writes visits down, one to a line of its log. As JSON, whatever a visitor sends stays
 * between its quotes. As text, which is how it did until 0.45.2, the name a visitor gives stands in the line
 * as it came, line breaks included: enough to write down a whole visit, from any address. Where no password
 * is asked for, it is the name in the address itself, as in `http://name@shop.test/`.
 */

const FILE_PATH = "TRAEFIK_ACCESSLOG_FILEPATH";
const FORMAT = "TRAEFIK_ACCESSLOG_FORMAT";
const DEFAULT_MODE = "TRAEFIK_ACCESSLOG_FIELDS_DEFAULTMODE";
const FIELD_PREFIX = "TRAEFIK_ACCESSLOG_FIELDS_NAMES_";

/** All the text ever said. With the rest, a line is twice as long and the same log goes back half as far. */
const FIELDS = [
  "ClientHost",
  "ClientUsername",
  "StartUTC",
  "RequestMethod",
  "RequestPath",
  "RequestProtocol",
  "DownstreamStatus",
  "DownstreamContentSize",
  "RequestCount",
  "RouterName",
  "ServiceURL",
  "Duration",
] as const;

/**
 * The proxy's settings for its log of visits. An owner who chose its format or its fields, for a program that
 * reads it, keeps the others as Traefik has them.
 */
export function visitLogEnv(ownNames: readonly string[]): Record<string, string> {
  // In a file, it is there for a program of the owner's, which knows the text it has always been.
  if (ownNames.includes(FILE_PATH)) {
    return { TRAEFIK_ACCESSLOG: "true" };
  }
  const chosen = ownNames.some(
    (name) => name === FORMAT || name === DEFAULT_MODE || name.startsWith(FIELD_PREFIX),
  );
  return {
    TRAEFIK_ACCESSLOG: "true",
    [FORMAT]: "json",
    ...(chosen
      ? {}
      : {
          [DEFAULT_MODE]: "drop",
          ...Object.fromEntries(FIELDS.map((field) => [`${FIELD_PREFIX}${field.toUpperCase()}`, "keep"])),
        }),
  };
}

/** Whether a proxy that runs with these settings writes visits as JSON. */
export const writesVisitsAsJson = (env: readonly string[]): boolean => env.includes(`${FORMAT}=json`);

/** Whether it writes just what is read here, so that {@link visitAsText} leaves out nothing an owner asked for. */
export const writesOurFields = (env: readonly string[]): boolean =>
  Object.entries(visitLogEnv([])).every(([name, value]) => env.includes(`${name}=${value}`));

export interface Visit {
  /** Every address it came through. The first is whatever its sender says it is. */
  chain: string;
  /** The name it signed in with, as it was typed. */
  account: string | null;
  at: Date;
  method: string;
  /** What it asked for, with what follows the `?`. */
  path: string;
  protocol: string;
  status: number;
  bytes: number;
  /** Where it says it comes from, and with which browser. Only there when an owner has the proxy keep them. */
  referrer: string | null;
  browser: string | null;
  /** How many the proxy had answered by then, this one included. */
  count: number;
  /** The route that took it. */
  router: string | null;
  /** Where it was sent inside. */
  sentTo: string | null;
  ms: number;
}

const text = (value: unknown): string | null =>
  typeof value === "string" && value !== "" && value !== "-" ? value : null;
const figure = (value: unknown): number => (typeof value === "number" ? value : 0);

/** The visit a line of JSON tells. Null when it tells none: the proxy says other things there too. */
export function readVisitLine(line: string): Visit | null {
  if (!line.startsWith("{")) {
    return null;
  }
  let said: Record<string, unknown>;
  try {
    said = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  const chain = text(said.ClientHost);
  // An owner who wants the time of the server there has the proxy drop the other, as Traefik's own guide says.
  const at = new Date(text(said.StartUTC) ?? text(said.StartLocal) ?? Number.NaN);
  if (chain === null || Number.isNaN(at.getTime())) {
    return null;
  }
  return {
    chain,
    account: text(said.ClientUsername),
    at,
    method: text(said.RequestMethod) ?? "-",
    path: text(said.RequestPath) ?? "-",
    protocol: text(said.RequestProtocol) ?? "-",
    status: figure(said.DownstreamStatus),
    bytes: figure(said.DownstreamContentSize),
    referrer: text(said.request_Referer),
    browser: text(said["request_User-Agent"]),
    count: figure(said.RequestCount),
    router: text(said.RouterName),
    sentTo: text(said.ServiceURL),
    ms: Math.floor(figure(said.Duration) / 1_000_000),
  };
}

/** Keeps a value from ending where its writer would like it to: spaces and line breaks tell one from the next. */
export const inOnePiece = (value: string): string => value.replace(/[\s\p{Cc}]/gu, encodeURIComponent);

/** `28/Dec/2026:20:12:02 +0000`, as web servers write it. */
function clock(at: Date): string {
  const [, day, month, year, time] = at.toUTCString().split(" ");
  return `${day}/${month}/${year}:${time} +0000`;
}

/** The visit on one line, as the proxy's own text has it: what people and CrowdSec know how to read. */
export function visitAsText(visit: Visit): string {
  const chain = visit.chain
    .split(",")
    .map((hop) => inOnePiece(hop.trim()))
    .join(", ");
  const asked = [visit.method, visit.path, visit.protocol].map(inOnePiece).join(" ");
  const [account, router, sentTo] = [visit.account, visit.router, visit.sentTo].map((value) =>
    inOnePiece(value ?? "-"),
  );
  const [referrer, browser] = [visit.referrer, visit.browser].map((value) => JSON.stringify(value ?? "-"));
  return `${chain} - ${account} [${clock(visit.at)}] "${asked}" ${visit.status} ${visit.bytes} ${referrer} ${browser} ${visit.count} "${router}" "${sentTo}" ${visit.ms}ms`;
}
