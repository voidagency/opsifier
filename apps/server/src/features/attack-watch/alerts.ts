import type { AttackKind } from "@opsifier/contract";
import { z } from "zod";
import { exceptionOrigin } from "../../core/proxy";
import { siblingName } from "../services/compile/protection";

/** One time an address set a rule off, as this server keeps it. */
export interface SeenAlert {
  number: number;
  at: Date;
  rule: string;
  address: string;
  country: string | null;
  network: string | null;
  sites: string[];
  paths: string[];
}

const alertShape = z.object({
  id: z.number().int(),
  scenario: z.string().min(1),
  created_at: z.iso.datetime({ offset: true }),
  /** False for a rule that only takes note, and would never have an address blocked. */
  remediation: z.boolean().optional(),
  source: z.object({
    scope: z.string(),
    value: z.string().min(1),
    cn: z.string().optional(),
    as_name: z.string().optional(),
  }),
  events: z
    .array(z.object({ meta: z.array(z.object({ key: z.string(), value: z.string() })).nullish() }))
    .nullish(),
});

const MAX_KEPT = 5;
const MAX_TEXT = 200;

/** Up to a handful of different values, in the order they came. */
const some = (values: readonly string[]): string[] =>
  [...new Set(values.filter((value) => value !== "" && value !== "-"))].slice(0, MAX_KEPT);

/** What follows the `?` can hold anything, a password included, and what is odd in a path stays out of a page. */
const barePath = (path: string): string =>
  (path.split(/[?#]/, 1)[0] ?? "").replace(/\p{C}/gu, "").slice(0, MAX_TEXT);

/** What CrowdSec answers when it is asked for its alerts. One that can't be read is left out. */
export function readAlerts(json: string): SeenAlert[] {
  const text = json.trim();
  const listed: unknown = text === "" ? null : JSON.parse(text);
  if (listed === null) {
    return [];
  }
  return z
    .array(z.unknown())
    .parse(listed)
    .flatMap((item) => {
      const { data } = alertShape.safeParse(item);
      if (data === undefined || data.remediation === false || data.source.scope.toLowerCase() !== "ip") {
        return [];
      }
      const all = (key: string) =>
        (data.events ?? []).flatMap(({ meta }) => meta?.find((entry) => entry.key === key)?.value ?? []);
      return [
        {
          number: data.id,
          at: new Date(data.created_at),
          rule: data.scenario.slice(0, MAX_TEXT),
          address: data.source.value,
          country: /^[A-Z]{2}$/.test(data.source.cn ?? "") ? (data.source.cn as string) : null,
          network: data.source.as_name?.slice(0, MAX_TEXT) || null,
          sites: some(all("traefik_router_name").flatMap((name) => siteOf(name) ?? [])),
          paths: some(all("http_path").map(barePath)),
        },
      ];
    });
}

/** What the panel itself is called among the sites. No service can have this name. */
export const PANEL_SITE = "_panel";

const RELAYED = /^relayed-/;
const ROUTE = /^https?-(.+)-\d+$/;

/** The service a route of the proxy leads to, by its qualified name. Null for one that leads to no site. */
export function siteOf(router: string): string | null {
  const name = router.replace(/@[a-z]+$/, "");
  const plain = siblingName(name) ?? name;
  const route = (exceptionOrigin(plain) ?? plain).replace(RELAYED, "");
  if (route.startsWith("opsifier-panel")) {
    return PANEL_SITE;
  }
  return ROUTE.exec(route)?.[1] ?? null;
}

/** The first that fits wins: CrowdSec names its rules after what they look for. */
const KINDS: ReadonlyArray<readonly [RegExp, AttackKind]> = [
  [/cve|vmsa|log4j|spring4shell|thinkphp|netgear|w00tw00t|backdoor|[-_]rce/i, "known_hole"],
  [/sqli|xss|path-traversal|inject/i, "injection"],
  [/sensitive-files|git-config|dotenv/i, "secrets"],
  [/admin-interface|sap-interface|wordpress-scan/i, "admin"],
  [/[-_]bf\b|bruteforce/i, "passwords"],
  [/crawl|bad-user-agent|scraper/i, "crawling"],
  [/prob+ing|scan|generic-test/i, "probing"],
];

export const kindOf = (rule: string): AttackKind => KINDS.find(([names]) => names.test(rule))?.[1] ?? "other";
