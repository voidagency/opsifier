import { once } from "node:events";
import { type AddressInfo, createServer } from "node:net";
import { type ConnectionOptions, connect } from "node:tls";
import { expect, it } from "vitest";
import { askedServer, MAX_HELLO_BYTES } from "./hello";
import { relayName } from "./identity";

/** What a TLS client says first, as it leaves it. */
async function helloOf(options: ConnectionOptions): Promise<Buffer> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = connect({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, ...options });
  client.on("error", () => {});
  const [socket] = await once(server, "connection");
  const [hello] = await once(socket, "data");
  client.destroy();
  server.close();
  return hello as Buffer;
}

const NAME = relayName("n1");

it("finds the name a connection asks for, however it is cut", async () => {
  const hello = await helloOf({ servername: NAME, ALPNProtocols: ["http/1.1"] });
  expect(askedServer(hello)).toBe(NAME);
  expect(askedServer(Buffer.concat([hello, Buffer.from("what comes after")]))).toBe(NAME);
  for (let length = 0; length < hello.length; length++) {
    expect(askedServer(hello.subarray(0, length))).toBeUndefined();
  }
});

it("puts a message together that came in several records", async () => {
  const hello = await helloOf({ servername: NAME.toUpperCase() });
  const message = hello.subarray(5);
  const record = (part: Buffer) => {
    const header = Buffer.from([22, 3, 1, 0, 0]);
    header.writeUInt16BE(part.length, 3);
    return Buffer.concat([header, part]);
  };
  const parts = [message.subarray(0, 2), message.subarray(2, 90), message.subarray(90)].map(record);
  expect(askedServer(Buffer.concat(parts))).toBe(NAME);
  expect(askedServer(Buffer.concat(parts.slice(0, 2)))).toBeUndefined();
});

it("finds none where there is none", async () => {
  expect(askedServer(await helloOf({}))).toBeNull();
  expect(askedServer(Buffer.from("GET / HTTP/1.1\r\n"))).toBeNull();
  // An alert, then a message that is not the first of a connection.
  expect(askedServer(Buffer.from([21, 3, 3, 0, 2, 2, 40]))).toBeNull();
  expect(askedServer(Buffer.from([22, 3, 3, 0, 4, 2, 0, 0, 0]))).toBeNull();
  // One whose parts are longer than it is.
  const broken = Buffer.concat([Buffer.from([22, 3, 1, 0, 40, 1, 0, 0, 36]), Buffer.alloc(36, 255)]);
  expect(askedServer(broken)).toBeNull();
});

it("goes on asking for more of one that says it is longer than any", () => {
  const endless = Buffer.concat([Buffer.from([22, 3, 1, 255, 255, 1, 255, 255, 255]), Buffer.alloc(65_531)]);
  expect(endless.length).toBeGreaterThan(MAX_HELLO_BYTES);
  expect(askedServer(endless)).toBeUndefined();
});
