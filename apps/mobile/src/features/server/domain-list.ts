import type { DomainsOverview } from "@opsifier/contract";

export type OverviewDomain = DomainsOverview["domains"][number];

/** What a person has to do something about, or may. */
const TROUBLE: ReadonlySet<OverviewDomain["tls"]> = new Set(["expired", "expiring", "unreadable", "pending"]);

export const isInTrouble = (domain: OverviewDomain): boolean => domain.https && TROUBLE.has(domain.tls);

/** Where a domain leads, in words: its service, or the servers it is sent to. */
export const destinationOf = (domain: OverviewDomain): string =>
  domain.destination === "service"
    ? `${domain.projectName} / ${domain.serviceName}`
    : domain.servers.map(({ url }) => url).join(", ");

/** Those whose name or destination holds every word, by name. */
export function searchDomains(domains: readonly OverviewDomain[], words: string): OverviewDomain[] {
  const wanted = words.toLowerCase().split(/\s+/).filter(Boolean);
  return domains
    .filter((domain) => {
      const text = `${domain.host}${domain.path} ${destinationOf(domain)}`.toLowerCase();
      return wanted.every((word) => text.includes(word));
    })
    .sort((a, b) => a.host.localeCompare(b.host) || a.path.localeCompare(b.path));
}
