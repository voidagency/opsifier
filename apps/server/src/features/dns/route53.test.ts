import {
  ChangeResourceRecordSetsCommand,
  GetChangeCommand,
  GetHostedZoneCommand,
  InvalidChangeBatch,
  ListHostedZonesCommand,
  ListResourceRecordSetsCommand,
  Route53Client,
} from "@aws-sdk/client-route-53";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Route53StandIn, STAND_IN_SERVERS } from "../../testing/route53";
import { DnsError } from "./provider";
import { Route53 } from "./route53";

const KEY = { accessKeyId: "AKIAEXAMPLEEXAMPLE00", secretAccessKey: "not/a+real=secret" };
const ZONE = "Z0EXAMPLE";

let aws: Route53StandIn;

beforeEach(() => {
  aws = new Route53StandIn(KEY);
  aws.zones = [
    {
      id: ZONE,
      name: "example.com",
      records: [
        { name: "example.com", type: "A", ttl: 300, values: ["192.0.2.1"] },
        { name: "example.com", type: "MX", ttl: 3600, values: ["10 mail.example.com."] },
        { name: "*.example.com", type: "A", ttl: 300, values: ["192.0.2.1"] },
        { name: "shop.example.com", type: "CNAME", ttl: 60, values: ["Front.Example.net."] },
        { name: "cdn.example.com", type: "A", alias: "d1.cloudfront.net" },
        { name: "far.example.com", type: "A", ttl: 60, values: ["192.0.2.8"], identifier: "one" },
        { name: "far.example.com", type: "A", ttl: 60, values: ["192.0.2.9"], identifier: "two" },
      ],
    },
    { id: "Z0PRIVATE", name: "inside.example", isPrivate: true, records: [] },
  ];
});

afterEach(() => aws.close());

const open = (options: Partial<ConstructorParameters<typeof Route53>[0]> = {}) =>
  new Route53({ key: KEY, zoneIds: [], http: aws.fetch, retryDelaysMs: [1, 1], ...options });

const failureOf = async (work: Promise<unknown>): Promise<DnsError> => {
  const error = await work.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(DnsError);
  return error as DnsError;
};

describe("Route 53", () => {
  it("lists the public zones a key reaches, with the servers each was given", async () => {
    expect(await open().zones()).toEqual([{ id: ZONE, name: "example.com", nameServers: STAND_IN_SERVERS }]);
  });

  it("keeps to the zones it was told, without listing the others", async () => {
    await open({ zoneIds: [ZONE] }).zones();
    expect(aws.asked).toEqual([`GET /2013-04-01/hostedzone/${ZONE}`]);
  });

  it("goes through every page of zones and of records", async () => {
    aws.pageSize = 2;
    aws.zones.push(
      { id: "Z0OTHER", name: "example.org", records: [] },
      { id: "Z0THIRD", name: "example.net", records: [] },
    );
    expect((await open().zones()).map(({ name }) => name)).toEqual([
      "example.com",
      "example.org",
      "example.net",
    ]);
    expect(await open().records(ZONE)).toHaveLength(7);
  });

  it("reads names, values and what a record takes after as people write them", async () => {
    const records = await open().records(ZONE);
    expect(records.find(({ name }) => name === "*.example.com")).toMatchObject({
      type: "A",
      ttl: 300,
      values: ["192.0.2.1"],
      alias: null,
      routed: false,
    });
    expect(records.find(({ name }) => name === "cdn.example.com")).toMatchObject({
      ttl: null,
      values: [],
      alias: "d1.cloudfront.net",
    });
    expect(records.filter(({ routed }) => routed)).toHaveLength(2);
  });

  it("replaces records whole, and tells when every server has them", async () => {
    const route53 = open();
    const records = await route53.records(ZONE);
    const change = await route53.change(ZONE, {
      remove: records.filter(({ name }) => name === "shop.example.com"),
      create: [route53.addressRecord("shop.example.com", "2001:db8::1", 300)],
    });
    expect(aws.recordsOf("example.com", "shop.example.com")).toEqual({ AAAA: ["2001:db8::1"] });
    expect(await route53.settled(change)).toBe(false);
    expect(await route53.settled(change)).toBe(true);
  });

  it.each(["*.example.com", "cdn.example.com", "shop.example.com"])(
    "takes out %s as it was read, and puts it back the same",
    async (name) => {
      const route53 = open();
      const before = structuredClone(aws.zone("example.com").records);
      const own = (await route53.records(ZONE)).filter((record) => record.name === name);
      const created = route53.addressRecord(name, "192.0.2.7", 300);
      await route53.change(ZONE, { remove: own, create: [created] });
      expect(aws.recordsOf("example.com", name)).toEqual({ A: ["192.0.2.7"] });
      const now = (await route53.records(ZONE)).filter((record) => record.name === name);
      await route53.change(ZONE, { remove: now, create: own });
      const normal = (records: typeof before) =>
        records
          .map((record) =>
            JSON.stringify({ ...record, values: record.values?.map((value) => value.toLowerCase()) }),
          )
          .sort();
      expect(normal(aws.zone("example.com").records)).toEqual(normal(before));
    },
  );

  it("changes nothing when one part of a change does not fit", async () => {
    const route53 = open();
    const stale = route53.addressRecord("example.com", "192.0.2.99", 300);
    const error = await failureOf(
      route53.change(ZONE, {
        remove: [stale],
        create: [route53.addressRecord("new.example.com", "192.0.2.1", 300)],
      }),
    );
    expect(error.kind).toBe("changed");
    expect(error.message).toContain("do not match the current values");
    expect(aws.recordsOf("example.com", "new.example.com")).toEqual({});
  });

  it("reads a refusal in the other form it can have", async () => {
    aws.instead.push(() => ({
      status: 400,
      body: '<InvalidChangeBatch xmlns="https://route53.amazonaws.com/doc/2013-04-01/"><Messages><Message>It was not found</Message></Messages></InvalidChangeBatch>',
    }));
    const error = await failureOf(open().change(ZONE, { remove: [], create: [] }));
    expect(error).toMatchObject({
      kind: "changed",
      message: "Route 53 left the records as they are: It was not found",
    });
  });

  it("says apart a wrong key, a missing right and a zone that is not there", async () => {
    const wrongSecret = await failureOf(open({ key: { ...KEY, secretAccessKey: "other" } }).zones());
    expect(wrongSecret.kind).toBe("key");
    expect(wrongSecret.message).not.toContain("other");
    expect(
      (await failureOf(open({ key: { ...KEY, accessKeyId: "AKIAUNKNOWN000000000" } }).zones())).kind,
    ).toBe("key");
    expect((await failureOf(open({ zoneIds: ["Z0NOWHERE"] }).zones())).kind).toBe("not_found");

    aws.instead.push(() => ({
      status: 403,
      body: "<ErrorResponse><Error><Type>Sender</Type><Code>AccessDenied</Code><Message>User: arn:aws:iam::123456789012:user/panel is not authorized to perform: route53:ListHostedZones on resource: * because no identity-based policy allows it</Message></Error></ErrorResponse>",
    }));
    const denied = await failureOf(open().zones());
    expect(denied.kind).toBe("denied");
    expect(denied.message).toBe(
      "Route 53 refuses: This key is not authorized to perform: route53:ListHostedZones on resource: * because no identity-based policy allows it",
    );
  });

  it("asks again when it came too soon, a change included, since nothing was done", async () => {
    const throttled = () => ({
      status: 400,
      body: "<ErrorResponse><Error><Code>Throttling</Code><Message>Rate exceeded</Message></Error></ErrorResponse>",
    });
    aws.instead.push(throttled);
    const route53 = open();
    await route53.change(ZONE, {
      remove: [],
      create: [route53.addressRecord("new.example.com", "192.0.2.1", 300)],
    });
    expect(aws.recordsOf("example.com", "new.example.com")).toEqual({ A: ["192.0.2.1"] });
  });

  it("reads again after a silence, and never sends a change twice", async () => {
    aws.instead.push(() => null);
    expect(await open({ zoneIds: [ZONE] }).zones()).toHaveLength(1);

    aws.asked.length = 0;
    aws.instead.push(() => null);
    const route53 = open();
    const error = await failureOf(
      route53.change(ZONE, {
        remove: [],
        create: [route53.addressRecord("new.example.com", "192.0.2.1", 300)],
      }),
    );
    expect(error.kind).toBe("unreachable");
    expect(aws.asked).toHaveLength(1);
  });
});

/** What AWS's own client makes of the stand-in: the tests above are only worth what it is. */
describe("The stand-in for Route 53", () => {
  it("is taken for the real one by AWS's client", async () => {
    aws.pageSize = 3;
    const client = new Route53Client({
      region: "us-east-1",
      endpoint: await aws.listen(),
      credentials: KEY,
      maxAttempts: 1,
    });
    const { HostedZones: zones } = await client.send(new ListHostedZonesCommand({}));
    expect(zones?.map(({ Id, Name }) => [Id, Name])).toEqual([
      [`/hostedzone/${ZONE}`, "example.com."],
      ["/hostedzone/Z0PRIVATE", "inside.example."],
    ]);
    const { DelegationSet } = await client.send(new GetHostedZoneCommand({ Id: ZONE }));
    expect(DelegationSet?.NameServers).toEqual(STAND_IN_SERVERS);

    const first = await client.send(new ListResourceRecordSetsCommand({ HostedZoneId: ZONE }));
    expect(first.ResourceRecordSets?.map(({ Name }) => Name)).toEqual([
      "example.com.",
      "example.com.",
      "\\052.example.com.",
    ]);
    const second = await client.send(
      new ListResourceRecordSetsCommand({
        HostedZoneId: ZONE,
        StartRecordName: first.NextRecordName,
        StartRecordType: first.NextRecordType,
      }),
    );
    expect(second.ResourceRecordSets?.[0]?.Name).toBe("cdn.example.com.");

    const wildcard = first.ResourceRecordSets?.[2];
    const { ChangeInfo } = await client.send(
      new ChangeResourceRecordSetsCommand({
        HostedZoneId: ZONE,
        ChangeBatch: {
          Changes: [
            { Action: "DELETE", ResourceRecordSet: wildcard },
            {
              Action: "CREATE",
              ResourceRecordSet: {
                Name: "*.example.com",
                Type: "A",
                TTL: 60,
                ResourceRecords: [{ Value: "192.0.2.2" }],
              },
            },
          ],
        },
      }),
    );
    expect(ChangeInfo?.Status).toBe("PENDING");
    expect(aws.recordsOf("example.com", "*.example.com")).toEqual({ A: ["192.0.2.2"] });
    await client.send(new GetChangeCommand({ Id: ChangeInfo?.Id }));
    const { ChangeInfo: later } = await client.send(new GetChangeCommand({ Id: ChangeInfo?.Id }));
    expect(later?.Status).toBe("INSYNC");

    const refused = await client
      .send(
        new ChangeResourceRecordSetsCommand({
          HostedZoneId: ZONE,
          ChangeBatch: { Changes: [{ Action: "DELETE", ResourceRecordSet: wildcard }] },
        }),
      )
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(InvalidChangeBatch);
    expect((refused as InvalidChangeBatch).message).toContain("do not match the current values");
    client.destroy();
  });
});
