/** One record set as its provider holds it. */
export interface RecordSet {
  /** `shop.example.com`, or `*.example.com`. */
  name: string;
  type: string;
  /** Null for one that takes after another name. */
  ttl: number | null;
  values: string[];
  /** The name it takes after, by a means of the provider's own rather than a CNAME. */
  alias: string | null;
  /** One of several under the same name, among which the provider picks for each visitor. */
  routed: boolean;
  /** As the provider wrote it, so that it can be taken out, and put back, to the letter. */
  raw: string;
}

export interface Zone {
  id: string;
  name: string;
  nameServers: string[];
}

export interface RecordChange {
  remove: readonly RecordSet[];
  create: readonly RecordSet[];
}

export type DnsErrorKind =
  /** The key itself is not accepted. */
  | "key"
  /** The key is, and lacks a right. */
  | "denied"
  | "not_found"
  /** The records are no longer those the change was made for. */
  | "changed"
  | "too_many"
  | "unreachable"
  | "failed";

/** Everything a provider can answer but what was asked. The message can be shown: it holds no secret. */
export class DnsError extends Error {
  override readonly name = "DnsError";

  constructor(
    readonly kind: DnsErrorKind,
    message: string,
  ) {
    super(message);
  }
}

/** Whoever keeps the records of a domain. */
export interface DnsProvider {
  /** The public zones within reach, with the name servers each was given. */
  zones(signal?: AbortSignal): Promise<Zone[]>;
  /** Every record set of a zone. */
  records(zoneId: string, signal?: AbortSignal): Promise<RecordSet[]>;
  /** An address record, ready to be created. */
  addressRecord(name: string, address: string, ttl: number): RecordSet;
  /** All of it or nothing. Answers with what {@link settled} is asked about. */
  change(zoneId: string, change: RecordChange, signal?: AbortSignal): Promise<string>;
  /** Whether every server of the provider answers with that change. */
  settled(changeId: string, signal?: AbortSignal): Promise<boolean>;
}
