import { createServer, type Server } from "node:http";
import { type AddressInfo, createServer as createNetServer, type Server as NetServer } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedDestination } from "./destinations";
import { connectionTo, resolveDestination } from "./destinations";
import { DeliveryError, post, type SenderOptions, sendSmtp } from "./senders";

/** What DNS answers in these tests. */
const names = vi.hoisted(() => new Map<string, Array<{ address: string; family: 4 | 6 }>>());

vi.mock("node:dns/promises", async (original) => ({
  ...(await original<typeof import("node:dns/promises")>()),
  lookup: async (host: string) => {
    const answer = names.get(host);
    if (answer === undefined) {
      throw new Error(`No such name: ${host}`);
    }
    return answer;
  },
}));

const options: SenderOptions = { allowPrivate: true, telegramApi: "" };
const HOST = "hook.example.com";
/** The server below only listens on the second one. */
const TWO_ADDRESSES: ResolvedDestination[] = [
  { address: "::1", family: 6 },
  { address: "127.0.0.1", family: 4 },
];
/** No machine has a route to it, so connecting to it fails at once, without a packet sent. */
const NO_ROUTE: ResolvedDestination = { address: "255.255.255.255", family: 4 };

const opened: Array<Server | NetServer> = [];

async function listen(server: Server | NetServer): Promise<number> {
  opened.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return (server.address() as AddressInfo).port;
}

beforeEach(() => names.clear());
afterEach(async () => {
  await Promise.all(
    opened.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

describe("a destination with several addresses", () => {
  it("is reached through the next one when the first leads nowhere", async () => {
    const port = await listen(createServer((_req, res) => res.writeHead(200).end("ok")));
    names.set(HOST, TWO_ADDRESSES);
    await expect(post(`http://${HOST}:${port}/`, "{}", {}, options)).resolves.toEqual({
      status: 200,
      body: "ok",
    });
  });

  it("is reached the same way for mail", async () => {
    const port = await listen(createNetServer((socket) => socket.end("554 closed for the night\r\n")));
    names.set(HOST, TWO_ADDRESSES);
    const config = {
      host: HOST,
      port,
      username: "",
      password: undefined,
      from: "panel@example.com",
      recipients: ["ops@example.com"],
    };
    const message = { eventId: "1", event: "test", title: "t", body: "b", at: new Date(0).toISOString() };
    // Its refusal is the proof that the server was reached.
    await expect(sendSmtp(config, message, options)).rejects.toThrow("554 closed for the night");
  });

  it("says why when none of them answers", async () => {
    const port = await listen(createNetServer());
    await new Promise<void>((resolve) => opened.splice(0)[0]?.close(() => resolve()));
    names.set(HOST, TWO_ADDRESSES);
    const failure = await post(`http://${HOST}:${port}/`, "{}", {}, options).catch((error: Error) => error);
    expect(failure).toBeInstanceOf(DeliveryError);
    expect((failure as Error).message).toContain(`127.0.0.1:${port}`);
  });

  it("is refused as soon as one of them is private", async () => {
    names.set(HOST, [
      { address: "1.1.1.1", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ]);
    await expect(resolveDestination(HOST, { allowPrivate: false })).rejects.toThrow("private address");
  });
});

describe("an address without a route", () => {
  // An error on a connection nobody listens to yet would be reported by Vitest, and stops a panel.
  it.each(["http", "https"])("is a message that was not delivered, over %s", async (protocol) => {
    names.set(HOST, [NO_ROUTE]);
    const failure = await post(`${protocol}://${HOST}/`, "{}", {}, options).catch((error: Error) => error);
    expect(failure).toBeInstanceOf(DeliveryError);
    expect((failure as Error).message).not.toBe("");
  });

  it("is given once the caller listens, never at once", async () => {
    for (const all of [true, false]) {
      const answered = vi.fn();
      connectionTo(TWO_ADDRESSES).lookup(HOST, { all }, answered);
      expect(answered).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(answered).toHaveBeenCalledOnce());
      expect(answered.mock.calls[0]).toEqual(all ? [null, TWO_ADDRESSES] : [null, "::1", 6]);
    }
  });
});
