import { createSocket, type Socket } from "node:dgram";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What each server answers of a name, by the address it is asked at. */
const known = vi.hoisted(() => ({ servers: new Map<string, Map<string, string[] | string>>() }));

vi.mock("node:dns/promises", () => {
  const failing = (code: string) => Object.assign(new Error(code), { code });
  return {
    Resolver: class {
      private at = ["usual"];
      setServers(addresses: string[]) {
        this.at = addresses;
      }
      private find(name: string) {
        const names = this.at.flatMap((address) => known.servers.get(address) ?? [])[0];
        if (names === undefined) {
          throw failing("ETIMEOUT");
        }
        return names.get(name);
      }
      async resolve4(name: string) {
        const found = this.find(name);
        if (!Array.isArray(found)) {
          throw failing(found === undefined ? "ENOTFOUND" : "ENODATA");
        }
        return found;
      }
      async resolve6(name: string) {
        this.find(name);
        throw failing("ENODATA");
      }
      async resolveCname(name: string) {
        const found = this.find(name);
        if (typeof found !== "string") {
          throw failing("ENODATA");
        }
        return [found];
      }
    },
  };
});

const { atServers, delegatedTo, question, serversIn } = await import("./source");

const ID = 0x1234;
const encode = (name: string): Buffer =>
  Buffer.concat([
    ...name.split(".").map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])),
    Buffer.from([0]),
  ]);

interface Written {
  name: Buffer;
  type: number;
  data: Buffer;
}
const ns = (of: string, server: string): Written => ({ name: encode(of), type: 2, data: encode(server) });
const soa = (of: string): Written => ({ name: encode(of), type: 6, data: Buffer.alloc(22) });

function answer(
  domain: string,
  {
    answers = [],
    authority = [],
    flags = 0x8000,
    id = ID,
  }: Partial<Record<"answers" | "authority", Written[]>> & {
    flags?: number;
    id?: number;
  },
): Buffer {
  const head = Buffer.alloc(12);
  [id, flags, 1, answers.length, authority.length, 0].forEach((value, index) => {
    head.writeUInt16BE(value, index * 2);
  });
  const records = [...answers, ...authority].flatMap(({ name, type, data }) => {
    const about = Buffer.alloc(10);
    about.writeUInt16BE(type, 0);
    about.writeUInt16BE(1, 2);
    about.writeUInt32BE(172_800, 4);
    about.writeUInt16BE(data.length, 8);
    return [name, about, data];
  });
  return Buffer.concat([head, encode(domain), Buffer.from([0, 2, 0, 1]), ...records]);
}

describe("the servers in an answer", () => {
  const read = (message: Buffer) => serversIn(message, ID, "example.com");

  it("are those the domain is sent on to, or those its own server names", () => {
    const servers = [ns("example.com", "NS2.example.net"), ns("Example.com", "ns1.example.net")];
    expect(read(answer("example.com", { authority: servers }))).toEqual([
      "ns1.example.net",
      "ns2.example.net",
    ]);
    expect(read(answer("example.com", { answers: servers }))).toEqual(["ns1.example.net", "ns2.example.net"]);
  });

  it("can be written as a pointer to letters that came before", () => {
    // `example.com` starts at byte 12, right after the header, and its `com` at byte 20.
    const server = Buffer.concat([Buffer.from([3]), Buffer.from("ns1"), Buffer.from([0xc0, 12])]);
    const message = answer("example.com", {
      authority: [{ name: Buffer.from([0xc0, 12]), type: 2, data: server }],
    });
    expect(read(message)).toEqual(["ns1.example.com"]);
  });

  it("are none for a domain nobody holds, or one that has no zone of its own", () => {
    expect(read(answer("example.com", { flags: 0x8403, authority: [soa("com")] }))).toEqual([]);
    expect(read(answer("example.com", { flags: 0x8400, authority: [soa("com")] }))).toEqual([]);
  });

  it("aren't known from an answer that sends elsewhere, is cut, failed, or is to another question", () => {
    const servers = [ns("example.com", "ns1.example.net")];
    expect(read(answer("example.com", { authority: [ns("com", "a.example.net")] }))).toBeNull();
    expect(read(answer("example.com", { flags: 0x8200, authority: servers }))).toBeNull();
    expect(read(answer("example.com", { flags: 0x8005 }))).toBeNull();
    expect(read(answer("example.com", { flags: 0x0000, authority: servers }))).toBeNull();
    expect(read(answer("example.com", { id: ID + 1, authority: servers }))).toBeNull();
  });

  it("aren't known from what is no answer at all", () => {
    const whole = answer("example.com", { authority: [ns("example.com", "ns1.example.net")] });
    for (let length = 0; length < whole.length; length += 1) {
      expect(read(whole.subarray(0, length))).toBeNull();
    }
    const circle = answer("example.com", {
      authority: [{ name: Buffer.from([0xc0, 29]), type: 2, data: Buffer.from([0xc0, 41]) }],
    });
    expect(read(circle)).toBeNull();
    expect(read(Buffer.alloc(600, 0xff))).toBeNull();
  });
});

describe("the servers a domain was given", () => {
  let registry: Socket;
  let port: number;
  let asked: string[];
  let reply: (id: number) => Buffer | null;

  beforeEach(async () => {
    asked = [];
    registry = createSocket("udp4");
    registry.on("message", (message, from) => {
      const id = message.readUInt16BE(0);
      expect(message).toEqual(question(id, "example.com"));
      asked.push(from.address);
      const said = reply(id);
      if (said !== null) {
        registry.send(said, from.port, from.address);
      }
    });
    await new Promise<void>((resolve) => registry.bind(0, "127.0.0.1", resolve));
    port = (registry.address() as AddressInfo).port;
  });
  afterEach(() => registry.close());

  const above = (servers: Record<string, string[]>) => ({
    resolveNs: async (domain: string) => servers[domain] ?? Promise.reject(new Error("ENODATA")),
    resolve4: async (server: string) => (server === "gone.example" ? [] : ["127.0.0.1"]),
  });
  const ask = (servers: Record<string, string[]>) =>
    delegatedTo("example.com", { resolver: above(servers), port, timeoutMs: 100 });

  it("are asked of those who answer for the domain above it", async () => {
    reply = (id) => answer("example.com", { id, authority: [ns("example.com", "ns1.example.net")] });
    expect(await ask({ com: ["a.example"], "example.com": ["old.example"] })).toEqual(["ns1.example.net"]);
    expect(await ask({ com: ["gone.example", "a.example"] })).toEqual(["ns1.example.net"]);
  });

  it("aren't known when nobody there says", async () => {
    reply = () => null;
    expect(await ask({ com: ["a.example", "b.example"] })).toBeNull();
    expect(asked).toHaveLength(2);
    expect(await ask({ com: ["gone.example"] })).toBeNull();
    expect(await ask({})).toBeNull();
    reply = () => Buffer.from("nonsense");
    expect(await ask({ com: ["a.example"] })).toBeNull();
  });
});

describe("asking the servers of a zone", () => {
  const SERVERS = ["ns1.example.net", "ns2.example.net"];

  beforeEach(() => {
    known.servers = new Map([
      [
        "usual",
        new Map([
          ["ns1.example.net", ["192.0.2.53"]],
          ["shop.example.com", ["198.51.100.9"]],
          ["front.example.org", ["203.0.113.4"]],
        ]),
      ],
      [
        "192.0.2.53",
        new Map<string, string[] | string>([
          ["shop.example.com", ["192.0.2.1"]],
          ["www.example.com", "front.example.org"],
        ]),
      ],
    ]);
  });

  it("gives what they say, not what is remembered", async () => {
    expect(await atServers(SERVERS)("shop.example.com")).toEqual({
      addresses: ["192.0.2.1"],
      complete: true,
    });
  });

  it("goes on to the name another one stands for", async () => {
    expect(await atServers(SERVERS)("www.example.com")).toEqual({
      addresses: ["203.0.113.4"],
      complete: true,
    });
  });

  it("says nothing of a name without an address there, or of servers nobody finds", async () => {
    expect(await atServers(SERVERS)("other.example.com")).toBeNull();
    expect(await atServers(["ns9.example.net"])("shop.example.com")).toBeNull();
  });

  it("leaves servers alone once they didn't answer", async () => {
    const ask = atServers(SERVERS);
    const names = known.servers.get("192.0.2.53") as Map<string, string[] | string>;
    known.servers.delete("192.0.2.53");
    expect(await ask("shop.example.com")).toBeNull();
    known.servers.set("192.0.2.53", names);
    expect(await ask("shop.example.com")).toBeNull();
    expect(await atServers(SERVERS)("shop.example.com")).not.toBeNull();
  });
});
