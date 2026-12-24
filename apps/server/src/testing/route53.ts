import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type AwsKey, encodeXml, xmlBlocks, xmlValue } from "../core/aws";

/**
 * Route 53 as far as this panel uses it, as strict as the real one: it checks the signature of each request,
 * deletes only what is given to the letter, creates only what is not there, and does all of a change or none.
 * The official client of AWS is run against it too, so that what it accepts and answers is not our own idea.
 */

export interface StandInRecord {
  /** `shop.example.com`, or `*.example.com`. */
  name: string;
  type: string;
  ttl?: number;
  values?: string[];
  alias?: string;
  /** For one of several under the same name. */
  identifier?: string;
}

export interface StandInZone {
  id: string;
  name: string;
  isPrivate?: boolean;
  nameServers?: string[];
  records: StandInRecord[];
}

export interface StandInRequest {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: string;
}

export interface StandInAnswer {
  status: number;
  body: string;
}

const NAMESPACE = "https://route53.amazonaws.com/doc/2013-04-01/";
const HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n';
export const STAND_IN_SERVERS = ["ns-1.awsdns-01.net", "ns-2.awsdns-02.org"];

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
const hmac = (key: Buffer | string, value: string): Buffer =>
  createHmac("sha256", key).update(value, "utf8").digest();

/** `*.example.com` comes back as `\052.example.com.`. */
const escapeName = (name: string): string =>
  `${name.replace(/[^a-z0-9._-]/g, (one) => `\\${one.charCodeAt(0).toString(8).padStart(3, "0")}`)}.`;
const readName = (name: string): string =>
  name
    .replace(/\\(\d{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)))
    .replace(/\.$/, "")
    .toLowerCase();

/** The order of a listing: by labels from the last to the first, a name before those under it. */
const orderOf = ({ name, type, identifier = "" }: StandInRecord): string =>
  [name.split(".").reverse().join("\u0002"), type, identifier].join("\u0001");

const failure = (status: number, code: string, message: string): StandInAnswer => ({
  status,
  body: `${HEAD}<ErrorResponse xmlns="${NAMESPACE}"><Error><Type>Sender</Type><Code>${code}</Code><Message>${encodeXml(message)}</Message></Error><RequestId>r-1</RequestId></ErrorResponse>`,
});

const sayRecord = ({ name, type, ttl, values, alias, identifier }: StandInRecord): string =>
  [
    `<ResourceRecordSet><Name>${escapeName(name)}</Name><Type>${type}</Type>`,
    identifier === undefined
      ? ""
      : `<SetIdentifier>${encodeXml(identifier)}</SetIdentifier><Weight>10</Weight>`,
    ttl === undefined ? "" : `<TTL>${ttl}</TTL>`,
    values === undefined
      ? ""
      : `<ResourceRecords>${values.map((value) => `<ResourceRecord><Value>${encodeXml(value)}</Value></ResourceRecord>`).join("")}</ResourceRecords>`,
    alias === undefined
      ? ""
      : `<AliasTarget><HostedZoneId>Z2FDTNDATAQYW2</HostedZoneId><DNSName>${escapeName(alias)}</DNSName><EvaluateTargetHealth>false</EvaluateTargetHealth></AliasTarget>`,
    "</ResourceRecordSet>",
  ].join("");

function readRecord(xml: string): StandInRecord {
  const ttl = xmlValue(xml, "TTL");
  const alias = xmlBlocks(xml, "AliasTarget")[0];
  const identifier = xmlValue(xml, "SetIdentifier");
  const values = xmlBlocks(xml, "ResourceRecord").map((record) => xmlValue(record, "Value") ?? "");
  return {
    name: readName(xmlValue(xml, "Name") ?? ""),
    type: xmlValue(xml, "Type") ?? "",
    ...(ttl === null ? {} : { ttl: Number(ttl) }),
    ...(values.length === 0 ? {} : { values }),
    ...(alias === undefined ? {} : { alias: readName(xmlValue(alias, "DNSName") ?? "") }),
    ...(identifier === null ? {} : { identifier }),
  };
}

const sameKey = (a: StandInRecord, b: StandInRecord): boolean =>
  a.name === b.name && a.type === b.type && a.identifier === b.identifier;
const sameContent = (a: StandInRecord, b: StandInRecord): boolean =>
  a.ttl === b.ttl &&
  a.alias === b.alias &&
  JSON.stringify([...(a.values ?? [])].sort()) === JSON.stringify([...(b.values ?? [])].sort());

export class Route53StandIn {
  zones: StandInZone[] = [];
  /** Every request it got, as `GET /2013-04-01/hostedzone`. */
  readonly asked: string[] = [];
  /** How many times it says that a change is still on its way to its servers. */
  pendingFor = 1;
  /** At most this many records at once, whatever is asked. */
  pageSize = 300;
  /** Answers in place of it, for as long as it has some. `null` stands for a network that gives nothing. */
  readonly instead: Array<(request: StandInRequest) => StandInAnswer | null | undefined> = [];
  private readonly pending = new Map<string, number>();
  private server: Server | undefined;

  constructor(readonly key: AwsKey) {}

  zone(name: string): StandInZone {
    const zone = this.zones.find((one) => one.name === name);
    if (zone === undefined) {
      throw new Error(`No zone ${name} here.`);
    }
    return zone;
  }

  /** What a name has, by type. */
  recordsOf(zone: string, name: string): Record<string, string[]> {
    return Object.fromEntries(
      this.zone(zone)
        .records.filter((record) => record.name === name)
        .map(({ type, values, alias }) => [type, values ?? [alias ?? ""]]),
    );
  }

  /** In place of `fetch`. */
  readonly fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const answer = this.handle({
      method: init?.method ?? "GET",
      url: new URL(String(input)),
      headers: Object.fromEntries(new Headers(init?.headers)),
      body: typeof init?.body === "string" ? init.body : "",
    });
    if (answer === null) {
      throw new TypeError("fetch failed");
    }
    return new Response(answer.body, { status: answer.status, headers: { "content-type": "text/xml" } });
  }) as typeof fetch;

  /** The same over HTTP, for a client that brings its own. */
  async listen(): Promise<string> {
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const answer = this.handle({
          method: request.method ?? "GET",
          url: new URL(request.url ?? "/", `http://${request.headers.host}`),
          headers: Object.fromEntries(
            Object.entries(request.headers).map(([name, value]) => [name, String(value)]),
          ),
          body: Buffer.concat(chunks).toString("utf8"),
        });
        if (answer === null) {
          request.destroy();
          return;
        }
        response.writeHead(answer.status, { "content-type": "text/xml" }).end(answer.body);
      });
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    await new Promise((resolve) => this.server?.close(resolve) ?? resolve(undefined));
  }

  handle(request: StandInRequest): StandInAnswer | null {
    const { method, url, body } = request;
    this.asked.push(`${method} ${url.pathname}`);
    const instead = this.instead.shift()?.(request);
    if (instead !== undefined) {
      return instead;
    }
    const refusal = this.verify(request);
    if (refusal !== null) {
      return refusal;
    }
    const [, version, root, id, rest] = url.pathname.split("/");
    if (version !== "2013-04-01") {
      return failure(404, "UnknownOperationException", "");
    }
    if (root === "change" && id !== undefined) {
      return this.sayChange(id);
    }
    if (root !== "hostedzone") {
      return failure(404, "UnknownOperationException", "");
    }
    if (id === undefined || id === "") {
      return this.listZones(url.searchParams);
    }
    const zone = this.zones.find((one) => one.id === id);
    if (zone === undefined) {
      return failure(404, "NoSuchHostedZone", `No hosted zone found with ID: ${id}`);
    }
    if (rest === undefined) {
      return this.sayZone(zone);
    }
    return method === "POST" ? this.change(zone, body) : this.listRecords(zone, url.searchParams);
  }

  /** What AWS does with a signature: makes it again from what arrived, and compares. */
  private verify({ method, url, headers, body }: StandInRequest): StandInAnswer | null {
    const wrong = failure(
      403,
      "SignatureDoesNotMatch",
      "The request signature we calculated does not match the signature you provided.",
    );
    const match =
      /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, ?SignedHeaders=([^,]+), ?Signature=([0-9a-f]{64})$/.exec(
        headers.authorization ?? "",
      );
    if (match === null) {
      return failure(403, "MissingAuthenticationToken", "Missing Authentication Token");
    }
    const [, keyId = "", date = "", region = "", service = "", signedHeaders = "", signature = ""] = match;
    if (keyId !== this.key.accessKeyId) {
      return failure(403, "InvalidClientTokenId", "The security token included in the request is invalid.");
    }
    if (region !== "us-east-1" || service !== "route53" || !signedHeaders.split(";").includes("host")) {
      return wrong;
    }
    const all: Record<string, string> = { host: url.host, ...headers };
    const query = [...url.searchParams]
      .map(
        ([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value).replaceAll("*", "%2A")}`,
      )
      .sort()
      .join("&");
    const canonical = [
      method,
      url.pathname,
      query,
      ...signedHeaders.split(";").map((name) => `${name}:${(all[name] ?? "").trim()}`),
      "",
      signedHeaders,
      sha256(body),
    ].join("\n");
    const text = [
      "AWS4-HMAC-SHA256",
      headers["x-amz-date"],
      `${date}/${region}/${service}/aws4_request`,
      sha256(canonical),
    ].join("\n");
    const regionKey = hmac(hmac(`AWS4${this.key.secretAccessKey}`, date), region);
    const signing = hmac(hmac(regionKey, service), "aws4_request");
    const expected = Buffer.from(hmac(signing, text).toString("hex"));
    return timingSafeEqual(expected, Buffer.from(signature)) ? null : wrong;
  }

  private listZones(query: URLSearchParams): StandInAnswer {
    const size = Math.min(Number(query.get("maxitems") ?? 100), this.pageSize);
    const from = Math.max(
      0,
      this.zones.findIndex(({ id }) => id === query.get("marker")),
    );
    const page = this.zones.slice(from, from + size);
    const next = this.zones[from + size];
    return this.ok(
      "ListHostedZonesResponse",
      `<HostedZones>${page.map((zone) => this.describe(zone)).join("")}</HostedZones>` +
        `<IsTruncated>${next !== undefined}</IsTruncated>${next === undefined ? "" : `<NextMarker>${next.id}</NextMarker>`}<MaxItems>${size}</MaxItems>`,
    );
  }

  private describe({ id, name, isPrivate = false, records }: StandInZone): string {
    return `<HostedZone><Id>/hostedzone/${id}</Id><Name>${name}.</Name><CallerReference>1</CallerReference><Config><PrivateZone>${isPrivate}</PrivateZone></Config><ResourceRecordSetCount>${records.length}</ResourceRecordSetCount></HostedZone>`;
  }

  private sayZone(zone: StandInZone): StandInAnswer {
    const servers = zone.nameServers ?? STAND_IN_SERVERS;
    return this.ok(
      "GetHostedZoneResponse",
      this.describe(zone) +
        (zone.isPrivate === true
          ? ""
          : `<DelegationSet><NameServers>${servers.map((server) => `<NameServer>${server}</NameServer>`).join("")}</NameServers></DelegationSet>`),
    );
  }

  private listRecords(zone: StandInZone, query: URLSearchParams): StandInAnswer {
    const size = Math.min(Number(query.get("maxitems") ?? 300), this.pageSize);
    const records = [...zone.records].sort((a, b) => (orderOf(a) < orderOf(b) ? -1 : 1));
    const name = query.get("name");
    const start =
      name === null
        ? ""
        : orderOf({
            name: readName(name),
            type: query.get("type") ?? "",
            identifier: query.get("identifier") ?? "",
          });
    const left = records.filter((record) => orderOf(record) >= start);
    const next = left[size];
    return this.ok(
      "ListResourceRecordSetsResponse",
      `<ResourceRecordSets>${left.slice(0, size).map(sayRecord).join("")}</ResourceRecordSets>` +
        `<IsTruncated>${next !== undefined}</IsTruncated>` +
        (next === undefined
          ? ""
          : `<NextRecordName>${escapeName(next.name)}</NextRecordName><NextRecordType>${next.type}</NextRecordType>${next.identifier === undefined ? "" : `<NextRecordIdentifier>${next.identifier}</NextRecordIdentifier>`}`) +
        `<MaxItems>${size}</MaxItems>`,
    );
  }

  private change(zone: StandInZone, body: string): StandInAnswer {
    const records = [...zone.records];
    const wrong: string[] = [];
    const say = ({ name, type }: StandInRecord) => `[name='${escapeName(name)}', type='${type}']`;
    for (const change of xmlBlocks(body, "Change")) {
      const record = readRecord(xmlBlocks(change, "ResourceRecordSet")[0] ?? "");
      const at = records.findIndex((one) => sameKey(one, record));
      const known = records[at];
      switch (xmlValue(change, "Action")) {
        case "DELETE":
          if (known === undefined) {
            wrong.push(`Tried to delete resource record set ${say(record)} but it was not found`);
          } else if (!sameContent(known, record)) {
            wrong.push(
              `Tried to delete resource record set ${say(record)} but the values provided do not match the current values`,
            );
          } else {
            records.splice(at, 1);
          }
          break;
        case "CREATE": {
          const beside = records.filter(({ name }) => name === record.name);
          if (known !== undefined) {
            wrong.push(`Tried to create resource record set ${say(record)} but it already exists`);
          } else if (beside.some(({ type }) => type === "CNAME" || record.type === "CNAME")) {
            wrong.push(
              `RRSet of type ${record.type} with DNS name ${escapeName(record.name)} is not permitted as it conflicts with other records with the same DNS name in zone ${zone.name}.`,
            );
          } else if (record.name !== zone.name && !record.name.endsWith(`.${zone.name}`)) {
            wrong.push(
              `RRSet with DNS name ${escapeName(record.name)} is not permitted in zone ${zone.name}.`,
            );
          } else {
            records.push(record);
          }
          break;
        }
        default:
          return failure(400, "InvalidInput", "Unknown action");
      }
    }
    if (wrong.length > 0) {
      return failure(400, "InvalidChangeBatch", `[${wrong.join(", ")}]`);
    }
    zone.records = records;
    const id = `C${this.pending.size + 1}`;
    this.pending.set(id, this.pendingFor);
    return this.ok("ChangeResourceRecordSetsResponse", this.changeInfo(id, "PENDING"));
  }

  private sayChange(id: string): StandInAnswer {
    const left = this.pending.get(id);
    if (left === undefined) {
      return failure(404, "NoSuchChange", `Could not find resource with ID: ${id}`);
    }
    this.pending.set(id, Math.max(0, left - 1));
    return this.ok("GetChangeResponse", this.changeInfo(id, left > 0 ? "PENDING" : "INSYNC"));
  }

  private changeInfo(id: string, status: string): string {
    return `<ChangeInfo><Id>/change/${id}</Id><Status>${status}</Status><SubmittedAt>2026-01-01T00:00:00.000Z</SubmittedAt></ChangeInfo>`;
  }

  private ok(root: string, content: string): StandInAnswer {
    return { status: 200, body: `${HEAD}<${root} xmlns="${NAMESPACE}">${content}</${root}>` };
  }
}
