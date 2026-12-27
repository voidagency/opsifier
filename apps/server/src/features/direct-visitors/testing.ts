import type { TestContext } from "../../testing/harness";
import { Route53StandIn, STAND_IN_SERVERS } from "../../testing/route53";
import { dnsAccountsOf } from "../dns/accounts";
import { Route53 } from "../dns/route53";
import { siteRelaysOf } from "../site-relay/panel";
import { putSetting } from "../system/repo";
import { SERVER_IP_KEY } from "../system/service";
import { directVisitorsOf } from "./visitors";

export const HERE = "192.0.2.1";
export const ELSEWHERE = "198.51.100.9";
export const KEY = { accessKeyId: "AKIAEXAMPLEEXAMPLE00", secretAccessKey: "not/a+real=secret" };

/** `example.com` at a provider of the panel's, and every resolver going by what is written there. */
export class StandInDns {
  readonly aws = new Route53StandIn({ ...KEY });

  constructor(
    { deps }: TestContext,
    /** The addresses servers go by, which lead to themselves. */
    private readonly servers: readonly string[],
  ) {
    this.aws.zones = [
      {
        id: "Z0EXAMPLE",
        name: "example.com",
        records: [
          { name: "example.com", type: "SOA", ttl: 900, values: ["ns-1. host. 1 7200 900 1209600 300"] },
          { name: "example.com", type: "A", ttl: 300, values: [ELSEWHERE] },
          { name: "*.example.com", type: "A", ttl: 600, values: [HERE] },
          { name: "own.example.com", type: "A", ttl: 60, values: [HERE] },
        ],
      },
    ];
    putSetting(deps.db, SERVER_IP_KEY, HERE, new Date());
    const relays = siteRelaysOf(deps);
    relays.resolve = async (host) => ({ addresses: this.leads(host), complete: true });
    const accounts = dnsAccountsOf(deps);
    accounts.access = {
      open: ({ zoneIds, ...key }) => new Route53({ key, zoneIds, http: this.aws.fetch, retryDelaysMs: [] }),
      nameServers: async () => STAND_IN_SERVERS,
      atServers: () => async (host) => ({ addresses: this.leads(host), complete: true }),
    };
    relays.atSource = () => accounts.atSource();
    accounts.timing = {
      askEveryMs: 2,
      spreadLimitMs: 200,
      certificateAskedAtMs: [0, 30],
      certificateLimitMs: 80,
    };
    directVisitorsOf(deps).probes = {
      web: async () => true,
      serves: async () => true,
      timing: { askEveryMs: 2, serveLimitMs: 60 },
    };
  }

  recordsOf(name: string): Record<string, string[]> {
    return this.aws.recordsOf("example.com", name);
  }

  /** Where a name leads, by the records there are at this moment. */
  private leads(host: string): string[] {
    if (this.servers.includes(host)) {
      return [host];
    }
    const own = this.recordsOf(host);
    const { A, CNAME } = Object.keys(own).length > 0 ? own : this.recordsOf("*.example.com");
    return CNAME === undefined ? (A ?? []) : this.leads(String(CNAME[0]).replace(/\.$/, ""));
  }
}
