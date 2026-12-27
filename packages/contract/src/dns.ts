import { z } from "zod";
import { domainHost } from "./service-tabs/domains";

/** Who can keep the records of a domain. One for now. */
export const dnsAccountKinds = ["aws-route53"] as const;
export const dnsAccountKind = z.enum(dnsAccountKinds);
export type DnsAccountKind = z.infer<typeof dnsAccountKind>;

export const dnsActionTypes = {
  account: "dns.account",
  point: "dns.point",
  undo: "dns.undo",
} as const;

/** The steps of a change, as its Action reports them. */
export const dnsPhases = ["dns-check", "dns-certificates", "dns-write", "dns-spread", "dns-serve"] as const;

/** The records that say where visitors go. The panel leaves every other type alone. */
export const dnsLeadingTypes = ["A", "AAAA", "CNAME"] as const;

const ANY_UNDER = "*.";

/** Lowercase, and the way DNS writes a name typed in another script. */
function toRecordName(name: string): string {
  const under = name.startsWith(ANY_UNDER);
  const host = domainHost.safeParse(under ? name.slice(ANY_UNDER.length) : name);
  return host.success ? `${under ? ANY_UNDER : ""}${host.data}` : name;
}

/** `shop.example.com`, or `*.example.com` for every name under it that has no record of its own. */
export const dnsRecordName = z
  .string()
  .trim()
  .min(1, "Required")
  .max(255, "This is too long")
  .overwrite(toRecordName)
  .refine(
    (name) => domainHost.safeParse(name.startsWith(ANY_UNDER) ? name.slice(ANY_UNDER.length) : name).success,
    "Enter a full name such as shop.example.com or *.example.com",
  );

const text = (max: number) =>
  z
    .string("Required")
    .trim()
    .min(1, "Required")
    .max(max, "This is too long")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this rejects
    .regex(/^[^\u0000-\u001f\u007f]*$/, "Must not contain control characters");

/** As the console shows it, with or without what the API puts in front. */
const hostedZoneId = z
  .string()
  .trim()
  .toUpperCase()
  .overwrite((id) => id.replace(/^\/?HOSTEDZONE\//, ""))
  .regex(/^Z[A-Z0-9]{1,31}$/, "A hosted zone ID starts with Z, such as Z0123456789ABCDEFGHIJ");

/** What one account can be asked about at a time. An account with more has to name its zones. */
export const MAX_DNS_ZONES = 50;

const accountFields = {
  name: text(64),
  accessKeyId: text(128).regex(/^[A-Za-z0-9]{16,128}$/, "An access key ID is 16 letters and digits or more"),
  /** The zones the panel keeps to. None: all those the key can list. */
  zoneIds: z.array(hostedZoneId).max(MAX_DNS_ZONES, `At most ${MAX_DNS_ZONES} zones`).default([]),
};
const secretAccessKey = text(256);

/** POST /api/v1/dns/accounts. */
export const createDnsAccountRequest = z.strictObject({
  kind: dnsAccountKind.default("aws-route53"),
  ...accountFields,
  secretAccessKey,
});
export type CreateDnsAccountRequest = z.input<typeof createDnsAccountRequest>;
export type CreateDnsAccountFields = z.output<typeof createDnsAccountRequest>;

/** PUT /api/v1/dns/accounts/{id}. A secret left empty stays as it is. */
export const updateDnsAccountRequest = z.strictObject({
  ...accountFields,
  secretAccessKey: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    secretAccessKey.optional(),
  ),
});
export type UpdateDnsAccountRequest = z.input<typeof updateDnsAccountRequest>;
export type UpdateDnsAccountFields = z.output<typeof updateDnsAccountRequest>;

export const dnsAccountPath = z.object({ id: z.string().min(1).max(64) });

/** A domain as an account holds it. */
export const dnsZone = z.object({
  id: z.string(),
  name: z.string(),
  nameServers: z.array(z.string()),
  /**
   * Whether this is the zone the domain really uses: one can hold every record and send nobody anywhere,
   * when the registrar names other servers. Null when nobody could say.
   */
  inCharge: z.boolean().nullable(),
  /** The servers the domain uses, when they are others. */
  otherNameServers: z.array(z.string()),
});
export type DnsZone = z.infer<typeof dnsZone>;

export const dnsAccount = z.object({
  id: z.string(),
  name: z.string(),
  kind: dnsAccountKind,
  accessKeyId: z.string(),
  zoneIds: z.array(z.string()),
  /** What it holds, as last read. */
  zones: z.array(dnsZone),
  lastCheckAt: z.string().nullable(),
  /** Why the last reading failed, or null when it worked. */
  lastCheckError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type DnsAccount = z.infer<typeof dnsAccount>;

/** GET /api/v1/dns/accounts */
export const dnsAccountList = z.object({ accounts: z.array(dnsAccount) });
export type DnsAccountList = z.infer<typeof dnsAccountList>;

/** Where a name leads, seen from this panel. */
export const dnsNameState = z.enum([
  /** To a server that answers on it: the panel's own, or the one its service runs on. */
  "here",
  "elsewhere",
  /** No record says. */
  "nowhere",
  "unknown",
]);
export type DnsNameState = z.infer<typeof dnsNameState>;

export const dnsLock = z.enum([
  /** Several records share the name, and the provider picks one for each visitor. */
  "routing_policy",
  /** The domain uses other name servers: a change here would lead nobody anywhere. */
  "not_in_charge",
  /** Nobody could say which name servers the domain uses. */
  "not_known",
]);
export type DnsLock = z.infer<typeof dnsLock>;

export const dnsName = z.object({
  name: z.string(),
  zone: z.string(),
  /** The id of the account that holds the zone. */
  account: z.string(),
  state: dnsNameState,
  /** Addresses, or the other name it stands for. */
  leadsTo: z.array(z.string()),
  /** The server of this panel it leads to, `main` being the panel's own. Null for none of them. */
  server: z.string().nullable(),
  /** The wildcard whose record it follows, for want of its own. */
  follows: z.string().nullable(),
  /** Whether something here answers on it. */
  answered: z.boolean(),
  services: z.array(z.object({ project: z.string(), service: z.string(), node: z.string().nullable() })),
  /** Why the panel can't change it. Null when it can. */
  locked: dnsLock.nullable(),
  /** Stands for what was read. A change that gives it back is refused once the records are others. */
  seen: z.string(),
});
export type DnsName = z.infer<typeof dnsName>;

/** The servers a name can be sent to, with their address. */
const dnsServers = z.array(z.object({ node: z.string(), address: z.string() }));

/** GET /api/v1/dns/names: every name this panel answers on whose zone it was given. */
export const dnsNameList = z.object({
  names: z.array(dnsName),
  servers: dnsServers,
  /** Zones that could not be read: their names are missing from the list. */
  problems: z.array(z.object({ account: z.string(), zone: z.string(), message: z.string() })),
});
export type DnsNameList = z.infer<typeof dnsNameList>;

export const dnsNamePath = z.object({ name: dnsRecordName });

/** GET /api/v1/dns/names/{name}: one name, whether or not something here answers on it. */
export const dnsNameDetail = dnsName.extend({
  servers: dnsServers,
  /** How long visitors can go on being sent where it leads now, in seconds. */
  keptFor: z.number().int(),
  /** For a wildcard: the names this panel answers on that follow it, and go wherever it goes. */
  followers: z.array(z.string()),
});
export type DnsNameDetail = z.infer<typeof dnsNameDetail>;

/** A server of the panel, or an address outside it. `main` is the panel's own server: it answers for all. */
export const dnsTarget = z.union([
  z.strictObject({ node: z.string().min(1, "Required").max(32) }),
  z.strictObject({ address: z.union([z.ipv4(), z.ipv6()], "Enter an IP address") }),
]);
export type DnsTarget = z.infer<typeof dnsTarget>;

/** POST /api/v1/dns/names/{name}/point */
export const pointDnsNameRequest = z.strictObject({
  to: dnsTarget,
  /** From the last reading of the name, so that nothing is replaced that nobody saw. */
  seen: z.string().max(64).optional(),
});
export type PointDnsNameRequest = z.input<typeof pointDnsNameRequest>;

const dnsRecordLine = z.object({
  type: z.string(),
  values: z.array(z.string()),
  /** Null for one that takes after another name. */
  ttl: z.number().int().nullable(),
});
export type DnsRecordLine = z.infer<typeof dnsRecordLine>;

export const dnsChange = z.object({
  id: z.string(),
  name: z.string(),
  zone: z.string(),
  before: z.array(dnsRecordLine),
  after: z.array(dnsRecordLine),
  /** Where it led, and leads since. */
  from: z.array(z.string()),
  to: z.array(z.string()),
  changedBy: z.string().nullable(),
  changedAt: z.string(),
  actionId: z.string().nullable(),
  undone: z.boolean(),
  /** The last change of its name, in an account that is still there. */
  canUndo: z.boolean(),
});
export type DnsChange = z.infer<typeof dnsChange>;

/** GET /api/v1/dns/changes: the records this panel wrote, newest first. */
export const dnsChangeList = z.object({ changes: z.array(dnsChange) });
export type DnsChangeList = z.infer<typeof dnsChangeList>;

export const dnsChangePath = z.object({ id: z.string().min(1).max(64) });

/**
 * The least an access key has to be allowed on Route 53, as a policy to paste there: reading these zones,
 * and changing in them the records that say where names lead. Mail and everything else is out of reach.
 */
export function route53Policy(zoneIds: readonly string[]): object {
  const zones =
    zoneIds.length === 0
      ? "arn:aws:route53:::hostedzone/*"
      : zoneIds.map((id) => `arn:aws:route53:::hostedzone/${id}`);
  return {
    Version: "2012-10-17",
    Statement: [
      ...(zoneIds.length === 0
        ? [{ Effect: "Allow", Action: "route53:ListHostedZones", Resource: "*" }]
        : []),
      {
        Effect: "Allow",
        Action: ["route53:GetHostedZone", "route53:ListResourceRecordSets"],
        Resource: zones,
      },
      {
        Effect: "Allow",
        Action: "route53:ChangeResourceRecordSets",
        Resource: zones,
        Condition: {
          "ForAllValues:StringEquals": {
            "route53:ChangeResourceRecordSetsRecordTypes": [...dnsLeadingTypes],
            "route53:ChangeResourceRecordSetsActions": ["CREATE", "DELETE"],
          },
        },
      },
      { Effect: "Allow", Action: "route53:GetChange", Resource: "arn:aws:route53:::change/*" },
    ],
  };
}
