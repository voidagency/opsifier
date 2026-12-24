import { isIPv6 } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { MAX_DNS_ZONES } from "@opsifier/contract";
import {
  type AwsKey,
  canonicalQuery,
  encodeXml,
  sha256Hex,
  signRequest,
  xmlBlocks,
  xmlValue,
} from "../../core/aws";
import { DnsError, type DnsProvider, type RecordChange, type RecordSet, type Zone } from "./provider";

const ENDPOINT = "https://route53.amazonaws.com";
const VERSION = "2013-04-01";
const NAMESPACE = `https://route53.amazonaws.com/doc/${VERSION}/`;
/** Route 53 is one service for the whole world, signed for as if it were there. */
const SCOPE = { service: "route53", region: "us-east-1" };
const TIMEOUT_MS = 20_000;
/** What it gives at once. A zone holds 10,000 records at most, unless AWS was asked for more. */
const PAGE = "300";
const MAX_PAGES = 40;
/** An account is allowed ten requests a second. */
const AT_ONCE = 4;
const RETRY_DELAYS_MS = [500, 1500, 4000];

const NOT_THIS_KEY = new Set([
  "InvalidClientTokenId",
  "SignatureDoesNotMatch",
  "UnrecognizedClientException",
  "IncompleteSignature",
  "MissingAuthenticationToken",
  "ExpiredToken",
]);
/** Refused before anything was done, for having come too soon. */
const TOO_SOON = new Set(["Throttling", "ThrottlingException", "PriorRequestNotComplete"]);

/** Refused for now, and nothing was done: the same can be asked again. */
class AskAgain extends DnsError {}

export interface Route53Options {
  key: AwsKey;
  /** Those to keep to. None: every public zone the key can list. */
  zoneIds: readonly string[];
  http?: typeof fetch;
  now?: () => Date;
  /** Shorter in tests. */
  retryDelaysMs?: readonly number[];
}

/** Route 53 writes anything but letters, digits, dashes and underscores as an octal code. */
const readName = (escaped: string): string =>
  escaped
    .replace(/\\(\d{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)))
    .replace(/\.$/, "")
    .toLowerCase();

const bareId = (id: string): string => id.slice(id.lastIndexOf("/") + 1);

function readRecordSet(raw: string): RecordSet {
  const alias = xmlBlocks(raw, "AliasTarget")[0];
  const ttl = xmlValue(raw, "TTL");
  return {
    name: readName(xmlValue(raw, "Name") ?? ""),
    type: xmlValue(raw, "Type") ?? "",
    ttl: ttl === null ? null : Number(ttl),
    values: xmlBlocks(raw, "ResourceRecord").flatMap((record) => xmlValue(record, "Value") ?? []),
    alias: alias === undefined ? null : readName(xmlValue(alias, "DNSName") ?? ""),
    routed: xmlValue(raw, "SetIdentifier") !== null,
    raw,
  };
}

/** What a refusal says, without the account number and the user it names. */
const withoutIdentity = (message: string): string =>
  message.replace(/^User: \S+ is not/, "This key is not").replaceAll(/arn:aws:(?:iam|sts)::\S+/g, "this key");

export class Route53 implements DnsProvider {
  private readonly http: typeof fetch;
  private readonly now: () => Date;
  private readonly retryDelaysMs: readonly number[];

  constructor(private readonly options: Route53Options) {
    this.http = options.http ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  }

  async zones(signal?: AbortSignal): Promise<Zone[]> {
    const ids = this.options.zoneIds.length > 0 ? this.options.zoneIds : await this.publicZones(signal);
    const waiting = ids.map((id, index) => ({ id, index }));
    const found: Array<Zone | null> = [];
    const next = async (): Promise<void> => {
      for (let one = waiting.shift(); one !== undefined; one = waiting.shift()) {
        found[one.index] = await this.zone(one.id, signal);
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, next));
    return found.filter((zone) => zone !== null);
  }

  private async publicZones(signal?: AbortSignal): Promise<string[]> {
    const ids: string[] = [];
    let marker: string | null = null;
    do {
      const xml = await this.ask("GET", "hostedzone", {
        query: { maxitems: "100", ...(marker === null ? {} : { marker }) },
        signal,
      });
      for (const zone of xmlBlocks(xml, "HostedZone")) {
        if (xmlValue(zone, "PrivateZone") !== "true") {
          ids.push(bareId(xmlValue(zone, "Id") ?? ""));
        }
      }
      if (ids.length > MAX_DNS_ZONES) {
        throw new DnsError(
          "too_many",
          `This key reaches more than ${MAX_DNS_ZONES} zones. Name those the panel is to work with.`,
        );
      }
      marker = xmlValue(xml, "IsTruncated") === "true" ? xmlValue(xml, "NextMarker") : null;
    } while (marker !== null);
    return ids;
  }

  /** Null for a private one, which only answers inside a network of AWS. */
  private async zone(id: string, signal?: AbortSignal): Promise<Zone | null> {
    const xml = await this.ask("GET", `hostedzone/${id}`, { signal });
    if (xmlValue(xml, "PrivateZone") === "true") {
      return null;
    }
    return {
      id,
      name: readName(xmlValue(xmlBlocks(xml, "HostedZone")[0] ?? "", "Name") ?? ""),
      nameServers: xmlBlocks(xml, "NameServer").map((server) => readName(server)),
    };
  }

  async records(zoneId: string, signal?: AbortSignal): Promise<RecordSet[]> {
    const found: RecordSet[] = [];
    let from: Record<string, string> | null = {};
    for (let page = 0; from !== null; page += 1) {
      if (page === MAX_PAGES) {
        throw new DnsError("too_many", "This zone holds more records than the panel reads.");
      }
      const xml: string = await this.ask("GET", `hostedzone/${zoneId}/rrset`, {
        query: { maxitems: PAGE, ...from },
        signal,
      });
      found.push(...xmlBlocks(xml, "ResourceRecordSet").map(readRecordSet));
      const identifier = xmlValue(xml, "NextRecordIdentifier");
      from =
        xmlValue(xml, "IsTruncated") === "true"
          ? {
              name: xmlValue(xml, "NextRecordName") ?? "",
              type: xmlValue(xml, "NextRecordType") ?? "",
              ...(identifier === null ? {} : { identifier }),
            }
          : null;
    }
    return found;
  }

  addressRecord(name: string, address: string, ttl: number): RecordSet {
    const type = isIPv6(address) ? "AAAA" : "A";
    const raw =
      `<Name>${encodeXml(name)}</Name><Type>${type}</Type><TTL>${ttl}</TTL>` +
      `<ResourceRecords><ResourceRecord><Value>${encodeXml(address)}</Value></ResourceRecord></ResourceRecords>`;
    return { name, type, ttl, values: [address], alias: null, routed: false, raw };
  }

  async change(zoneId: string, { remove, create }: RecordChange, signal?: AbortSignal): Promise<string> {
    const step = (action: "DELETE" | "CREATE") => (set: RecordSet) =>
      `<Change><Action>${action}</Action><ResourceRecordSet>${set.raw}</ResourceRecordSet></Change>`;
    const body =
      `<?xml version="1.0" encoding="UTF-8"?><ChangeResourceRecordSetsRequest xmlns="${NAMESPACE}">` +
      `<ChangeBatch><Comment>Opsifier</Comment><Changes>` +
      [...remove.map(step("DELETE")), ...create.map(step("CREATE"))].join("") +
      `</Changes></ChangeBatch></ChangeResourceRecordSetsRequest>`;
    const xml = await this.ask("POST", `hostedzone/${zoneId}/rrset/`, { body, signal });
    return bareId(xmlValue(xml, "Id") ?? "");
  }

  async settled(changeId: string, signal?: AbortSignal): Promise<boolean> {
    return xmlValue(await this.ask("GET", `change/${changeId}`, { signal }), "Status") === "INSYNC";
  }

  /** What can be asked twice is, when the network or AWS has a moment. A change only when it was turned away. */
  private async ask(
    method: "GET" | "POST",
    path: string,
    request: { query?: Record<string, string>; body?: string; signal?: AbortSignal } = {},
  ): Promise<string> {
    for (const delay of this.retryDelaysMs) {
      try {
        return await this.send(method, path, request);
      } catch (error) {
        const again =
          error instanceof AskAgain ||
          (method === "GET" && error instanceof DnsError && error.kind === "unreachable");
        if (!again) {
          throw error;
        }
        await sleep(delay, undefined, { signal: request.signal });
      }
    }
    return this.send(method, path, request);
  }

  private async send(
    method: "GET" | "POST",
    path: string,
    {
      query = {},
      body = "",
      signal,
    }: { query?: Record<string, string>; body?: string; signal?: AbortSignal },
  ): Promise<string> {
    const search = canonicalQuery(query);
    const canonicalPath = `/${VERSION}/${path}`;
    const url = new URL(`${ENDPOINT}${canonicalPath}${search === "" ? "" : `?${search}`}`);
    const headers = signRequest(
      {
        method,
        url,
        canonicalPath,
        query: search,
        headers: body === "" ? {} : { "content-type": "application/xml" },
        payloadHash: sha256Hex(body),
      },
      SCOPE,
      this.options.key,
      this.now(),
    );
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    let response: Response;
    let xml: string;
    try {
      response = await this.http(url, {
        method,
        headers,
        redirect: "error",
        signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
        ...(body === "" ? {} : { body }),
      });
      xml = await response.text();
    } catch (error) {
      if (signal?.aborted === true) {
        throw signal.reason ?? error;
      }
      throw new DnsError("unreachable", "Route 53 did not answer.");
    }
    if (!response.ok) {
      throw refusalOf(response.status, xml);
    }
    return xml;
  }
}

function refusalOf(status: number, xml: string): DnsError {
  // A refused change can also be said in a form of its own, without a code.
  const code = xmlValue(xml, "Code") ?? (xml.includes("<InvalidChangeBatch") ? "InvalidChangeBatch" : "");
  const said = withoutIdentity(xmlValue(xml, "Message") ?? code);
  if (TOO_SOON.has(code)) {
    return new AskAgain("unreachable", "Route 53 is busy with earlier requests.");
  }
  if (NOT_THIS_KEY.has(code)) {
    return new DnsError("key", `Route 53 does not accept this access key: ${said}`);
  }
  if (status === 403) {
    return new DnsError("denied", `Route 53 refuses: ${said}`);
  }
  if (code === "NoSuchHostedZone") {
    return new DnsError("not_found", "Route 53 has no such zone.");
  }
  if (code === "InvalidChangeBatch") {
    return new DnsError(
      "changed",
      `Route 53 left the records as they are: ${said.replace(/^\[(.*)\]$/s, "$1")}`,
    );
  }
  if (status >= 500) {
    return new DnsError("unreachable", `Route 53 answered ${status}.`);
  }
  return new DnsError("failed", said === "" ? `Route 53 answered ${status}.` : `Route 53 said: ${said}`);
}
