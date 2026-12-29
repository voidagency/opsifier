import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakeExecConversation } from "../../core/docker";
import { createTestContext, type TestContext } from "../../testing/harness";
import { PROXY_SERVICE } from "../projects/network";
import { askRegistry, type RegistryRequest, RegistryUnreachableError } from "./transport";

const AT = { host: "shop_images", port: 5000 };
const ACCOUNT = { user: "opsifier", password: "p4ssw0rd-of-the-panel" };

let context: TestContext;
let heard: string;

beforeEach(async () => {
  context = await createTestContext();
  await context.docker.createService({
    Name: PROXY_SERVICE,
    TaskTemplate: { ContainerSpec: { Image: "traefik:3" } },
    Mode: { Replicated: { Replicas: 1 } },
  });
  heard = "";
});

afterEach(async () => {
  await context.close();
});

/** Has whatever is at the other end of the connection behave so, with each piece it is sent. */
function thereIs(heardBy: FakeExecConversation["heard"]): void {
  context.docker.execConversation = () => ({
    heard: (piece, speaker) => {
      heard += piece.toString("utf8");
      heardBy(piece, speaker);
    },
  });
}

const ask = (requests: RegistryRequest[], options = {}) =>
  askRegistry(context.deps, AT, ACCOUNT, requests, options);

describe("asking a registry", () => {
  it("sends each question once the one before it is answered, and reads what comes in any pieces", async () => {
    let answered = 0;
    thereIs((_piece, { say }) => {
      answered += 1;
      say("HTTP/1.1 200 OK\r\nContent-Le");
      say(`ngth: 3\r\n\r\nno${answered}`);
    });

    const answers = await ask([
      { method: "GET", path: "/v2/_catalog" },
      { method: "POST", path: "/v2/_zot/ext/search", body: '{"query":"é"}' },
    ]);

    expect(answers.map(({ status, body }) => [status, body.toString()])).toEqual([
      [200, "no1"],
      [200, "no2"],
    ]);
    const [first = "", second = ""] = heard.split(/(?=POST )/);
    expect(first).toMatch(/^GET \/v2\/_catalog HTTP\/1\.1\r\nHost: shop_images\r\n/);
    expect(first).toContain("Connection: keep-alive\r\n");
    expect(second).toContain("Content-Length: 14\r\n");
    expect(second).toContain("Connection: close\r\n");
  });

  it("goes through the proxy's container, and never shows a password among a command's arguments", async () => {
    thereIs((_piece, { say }) => say("HTTP/1.1 204 No Content\r\n\r\n"));
    await ask([{ method: "GET", path: "/v2/" }]);

    const { options } = context.docker.execs.at(-1) ?? {};
    expect(options?.command).toEqual(["timeout", "20", "nc", "shop_images", "5000"]);
    expect(JSON.stringify(options)).not.toContain(ACCOUNT.password);
    expect(heard).toContain(Buffer.from(`${ACCOUNT.user}:${ACCOUNT.password}`).toString("base64"));
  });

  it.each<[string, FakeExecConversation["heard"], RegExp]>([
    ["nobody is there", (_, { end }) => end(1, "nc: bad address 'shop_images'\n"), /bad address/],
    ["it hangs up", (_, { end }) => end(0), /without an answer/],
    [
      "it hangs up halfway",
      (_, { say, end }) => {
        say("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nhalf");
        end(0);
      },
      /./,
    ],
    ["it is no web server", (_, { say }) => say("SSH-2.0-OpenSSH_9.6\r\n\r\n"), /HTTP/],
    [
      "it goes on for too long",
      (_, { say }) => say(`HTTP/1.1 200 OK\r\nContent-Length: ${10 ** 9}\r\n\r\n`),
      /./,
    ],
  ])("says that it did not answer when %s", async (_what, heardBy, why) => {
    thereIs(heardBy);
    const failure = await ask([{ method: "GET", path: "/v2/" }]).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RegistryUnreachableError);
    expect((failure as Error).message).toMatch(why);
  });

  it("stops when whoever asked no longer wants to know", async () => {
    thereIs(() => {});
    const asking = new AbortController();
    const answer = ask([{ method: "GET", path: "/v2/" }], { signal: asking.signal });
    setTimeout(() => asking.abort(new Error("Cancelled.")), 20);
    const failure = await answer.catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(RegistryUnreachableError);
  });

  it("never writes a path that could be taken for more than one line", async () => {
    thereIs(() => {});
    await expect(ask([{ method: "GET", path: "/v2/ HTTP/1.1\r\nHost: x" }])).rejects.toThrow("printable");
    expect(heard).toBe("");
  });
});
