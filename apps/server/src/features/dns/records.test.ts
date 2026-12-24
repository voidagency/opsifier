import type { DnsZone } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import type { RecordSet } from "./provider";
import {
  addressesOf,
  afterChange,
  byName,
  fingerprint,
  followedBy,
  keptFor,
  leadsTo,
  lockOf,
  type OpenZone,
  ownRecords,
  sameRecords,
  zoneOf,
} from "./records";

const set = (name: string, type: string, values: string[], more: Partial<RecordSet> = {}): RecordSet => ({
  name,
  type,
  ttl: 300,
  values,
  alias: null,
  routed: false,
  raw: "",
  ...more,
});

const zone = (name: string, more: Partial<DnsZone> = {}): DnsZone => ({
  id: name,
  name,
  nameServers: [],
  inCharge: true,
  otherNameServers: [],
  ...more,
});

const SOA = "ns-1.example.net. hostmaster.example.com. 1 7200 900 1209600 86400";

const open = (records: RecordSet[], of: DnsZone = zone("example.com")): OpenZone => ({
  accountId: "account",
  zone: of,
  records: byName([
    set(of.name, "SOA", [SOA], { ttl: 900 }),
    set(of.name, "NS", ["ns-1.example.net."]),
    ...records,
  ]),
});

const lead = (name: string, from: OpenZone) => {
  const { sets, follows } = followedBy(name, from);
  return { to: leadsTo(sets), follows };
};

describe("Where a name leads", () => {
  const records = open([
    set("example.com", "A", ["192.0.2.1"]),
    set("*.example.com", "A", ["192.0.2.2"]),
    set("shop.example.com", "A", ["192.0.2.3"]),
    set("mail.example.com", "MX", ["10 mx.example.net."]),
    set("*.eu.example.com", "CNAME", ["Front.Example.net."]),
    set("deep.under.example.com", "TXT", ['"x"']),
    set("cdn.example.com", "A", [], { ttl: null, alias: "d1.cloudfront.net" }),
  ]);

  it("is its own record when it has one", () => {
    expect(lead("example.com", records)).toEqual({ to: ["192.0.2.1"], follows: null });
    expect(lead("shop.example.com", records)).toEqual({ to: ["192.0.2.3"], follows: null });
    expect(lead("*.example.com", records)).toEqual({ to: ["192.0.2.2"], follows: null });
    expect(lead("cdn.example.com", records)).toEqual({ to: ["d1.cloudfront.net"], follows: null });
  });

  it("is that of the closest wildcard above it otherwise, however deep it is", () => {
    expect(lead("blog.example.com", records)).toEqual({ to: ["192.0.2.2"], follows: "*.example.com" });
    expect(lead("a.b.example.com", records)).toEqual({ to: ["192.0.2.2"], follows: "*.example.com" });
    expect(lead("x.eu.example.com", records)).toEqual({
      to: ["front.example.net"],
      follows: "*.eu.example.com",
    });
    expect(lead("*.us.example.com", records)).toEqual({ to: ["192.0.2.2"], follows: "*.example.com" });
  });

  it("is nowhere for one that only has mail, which no wildcard answers for", () => {
    expect(lead("mail.example.com", records)).toEqual({ to: [], follows: null });
  });

  it("follows the wildcard for one that only has names under it", () => {
    expect(lead("under.example.com", records)).toEqual({ to: ["192.0.2.2"], follows: "*.example.com" });
  });

  it("does not go above its zone", () => {
    expect(lead("missing.example.com", open([]))).toEqual({ to: [], follows: null });
  });
});

describe("The zone to change", () => {
  const zones = [
    zone("example.com"),
    zone("eu.example.com"),
    zone("old.example.org", { inCharge: false }),
  ].map((one) => ({ zone: one }));
  const nameOf = (name: string) => zoneOf(name, zones)?.zone.name ?? null;

  it("is the closest one", () => {
    expect(nameOf("shop.example.com")).toBe("example.com");
    expect(nameOf("shop.eu.example.com")).toBe("eu.example.com");
    expect(nameOf("*.eu.example.com")).toBe("eu.example.com");
    expect(nameOf("eu.example.com")).toBe("eu.example.com");
    expect(nameOf("notexample.com")).toBeNull();
  });

  it("is one the domain uses, before a closer one it doesn't", () => {
    const both = [{ zone: zone("eu.example.com", { inCharge: false }) }, { zone: zone("example.com") }];
    expect(zoneOf("shop.eu.example.com", both)?.zone.name).toBe("example.com");
  });
});

describe("What the panel leaves alone", () => {
  it("is a zone the domain doesn't use, or of which nobody knows", () => {
    expect(lockOf("shop.example.com", open([], zone("example.com", { inCharge: false })))).toBe(
      "not_in_charge",
    );
    expect(lockOf("shop.example.com", open([], zone("example.com", { inCharge: null })))).toBe("not_known");
    expect(lockOf("shop.example.com", open([]))).toBeNull();
  });

  it("is a name given to other servers, with all that is under it", () => {
    const given = open([set("eu.example.com", "NS", ["ns.example.org."])]);
    expect(lockOf("eu.example.com", given)).toBe("not_in_charge");
    expect(lockOf("shop.eu.example.com", given)).toBe("not_in_charge");
    expect(lockOf("shop.example.com", given)).toBeNull();
  });

  it("is a name whose records depend on the visitor, though not one that follows such a wildcard", () => {
    const routed = open([
      set("far.example.com", "A", ["192.0.2.1"], { routed: true }),
      set("*.example.com", "A", ["192.0.2.1"], { routed: true }),
    ]);
    expect(lockOf("far.example.com", routed)).toBe("routing_policy");
    expect(lockOf("shop.example.com", routed)).toBeNull();
  });

  it("is any record that doesn't say where a name leads", () => {
    const mixed = open([
      set("example.com", "A", ["192.0.2.1"]),
      set("example.com", "AAAA", ["2001:db8::1"]),
      set("example.com", "MX", ["10 mx.example.net."]),
    ]);
    expect(ownRecords("example.com", mixed).map(({ type }) => type)).toEqual(["A", "AAAA"]);
    const after = afterChange(mixed, "example.com", {
      remove: ownRecords("example.com", mixed),
      create: [set("example.com", "A", ["192.0.2.9"])],
    });
    expect(after.records.get("example.com")?.map(({ type }) => type)).toEqual(["SOA", "NS", "MX", "A"]);
  });
});

describe("A change", () => {
  it("leaves a name to its wildcard once its last record is gone", () => {
    const before = open([
      set("*.example.com", "A", ["192.0.2.2"]),
      set("shop.example.com", "A", ["192.0.2.3"]),
    ]);
    const after = afterChange(before, "shop.example.com", {
      remove: ownRecords("shop.example.com", before),
      create: [],
    });
    expect(lead("shop.example.com", after)).toEqual({ to: ["192.0.2.2"], follows: "*.example.com" });
    expect(lead("shop.example.com", before).to).toEqual(["192.0.2.3"]);
  });

  it("is seen in what stands for a name, and the way records are written is not", () => {
    const one = open([set("shop.example.com", "A", ["192.0.2.1", "192.0.2.2"])]);
    const same = open([set("shop.example.com", "A", ["192.0.2.2", "192.0.2.1"], { raw: "<other/>" })]);
    const other = open([set("shop.example.com", "A", ["192.0.2.1"])]);
    const seen = (from: OpenZone) => fingerprint("shop.example.com", followedBy("shop.example.com", from));
    expect(seen(one)).toBe(seen(same));
    expect(seen(one)).not.toBe(seen(other));
    expect(sameRecords(ownRecords("shop.example.com", one), ownRecords("shop.example.com", same))).toBe(true);
  });
});

describe("How long an answer is kept", () => {
  it("is what the record says, or the zone for a name that isn't there", () => {
    const from = open([
      set("shop.example.com", "A", ["192.0.2.1"], { ttl: 3600 }),
      set("cdn.example.com", "A", [], { ttl: null, alias: "d1.cloudfront.net" }),
    ]);
    const kept = (name: string) => keptFor(followedBy(name, from).sets, from);
    expect(kept("shop.example.com")).toBe(3600);
    expect(kept("cdn.example.com")).toBe(60);
    expect(kept("missing.example.com")).toBe(900);
  });
});

describe("Where a name ends up", () => {
  const asked: string[] = [];
  const outside: Record<string, string[]> = { "front.example.net": ["198.51.100.1"] };
  const resolve = async (name: string) => {
    asked.push(name);
    return outside[name] ?? null;
  };

  it("goes through the names it takes after, in these zones and outside them", async () => {
    const from = open([
      set("a.example.com", "CNAME", ["b.example.com."]),
      set("b.example.com", "CNAME", ["front.example.net."]),
      set("lost.example.com", "CNAME", ["gone.example.net."]),
    ]);
    const end = (name: string) => addressesOf(followedBy(name, from).sets, [from], resolve);
    expect(await end("a.example.com")).toEqual(["198.51.100.1"]);
    expect(await end("lost.example.com")).toBeNull();
    expect(await end("missing.example.com")).toEqual([]);
  });

  it("gives up on names that go round in circles", async () => {
    const round = open([
      set("a.example.com", "CNAME", ["b.example.com."]),
      set("b.example.com", "CNAME", ["a.example.com."]),
    ]);
    expect(await addressesOf(followedBy("a.example.com", round).sets, [round], resolve)).toBeNull();
  });
});
