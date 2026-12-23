import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { LinkClient, LinkError, LinkRefusal, within } from "./client";
import { SharedRun } from "./shared-run";

let folder: string;
let server: Server;
let client: LinkClient;
let answer: RequestListener;

const said = z.object({ word: z.string() });
const ask = (options: { timeoutMs?: number; maxBytes?: number } = {}) =>
  client.json(said, { path: "/", timeoutMs: 5000, ...options });
/** Starts an answer, goes on with it for ever, and says so each time something of it went out. */
const endless: RequestListener = (_request, response) => {
  response.writeHead(200, { "content-type": "application/json" });
  const timer = setInterval(() => response.write(" "), 5);
  response.once("close", () => clearInterval(timer));
};

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "client-"));
  const socket = join(folder, "api.sock");
  server = createServer((request, response) => answer(request, response));
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  client = new LinkClient(socket);
});

afterEach(async () => {
  client.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(folder, { recursive: true, force: true });
});

describe("what a panel asks of a node", () => {
  it("is answered once the whole answer is there", async () => {
    answer = (_request, response) => {
      response.write('{"word":');
      setTimeout(() => response.end('"yes"}'), 20);
    };
    expect(await ask()).toEqual({ word: "yes" });
  });

  it("is given up on in time, also when the answer has started and never ends", async () => {
    answer = endless;
    const asked = performance.now();
    await expect(ask({ timeoutMs: 100 })).rejects.toThrow(new LinkError("It did not answer in time."));
    expect(performance.now() - asked).toBeLessThan(2000);
    answer = () => {};
    await expect(ask({ timeoutMs: 50 })).rejects.toThrow(LinkError);
  });

  it("is not read past what it may hold", async () => {
    answer = (_request, response) => response.end(JSON.stringify({ word: "x".repeat(4096) }));
    await expect(ask({ maxBytes: 1024 })).rejects.toThrow(new LinkRefusal(200, "Its answer is too long."));
    expect((await ask({ maxBytes: 8192 })).word).toHaveLength(4096);
  });

  it("ends when the node is let go, whatever it was waiting for, and nothing more is asked", async () => {
    let hanging = 0;
    answer = (request, response) => {
      hanging += 1;
      if (request.url === "/started") {
        endless(request, response);
      }
    };
    const waiting = [
      client.json(said, { path: "/started", timeoutMs: 60_000 }),
      client.json(said, { path: "/silent", timeoutMs: 60_000 }),
    ].map((asked) => asked.catch((error: unknown) => error));
    while (hanging < 2) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    client.close();
    expect(await Promise.all(waiting)).toEqual([expect.any(LinkError), expect.any(LinkError)]);
    await expect(ask()).rejects.toThrow(new LinkError("The link to it was closed."));
    expect(hanging).toBe(2);
  });
});

describe("waiting for a node", () => {
  it("lasts no longer than what was given to it", async () => {
    expect(await within(1000, Promise.resolve(7))).toBe(7);
    await expect(within(1000, Promise.reject(new Error("no")))).rejects.toThrow("no");
    await expect(within(20, new Promise(() => {}))).rejects.toThrow("It did not answer in time.");
  });
});

describe("work that many ask for at once", () => {
  it("is done once for those who ask before it begins, and once more for all who ask during it", async () => {
    let runs = 0;
    const ends: Array<() => void> = [];
    const shared = new SharedRun(() => {
      runs += 1;
      return new Promise<void>((resolve) => ends.push(resolve));
    });
    const first = shared.run();
    const others = Array.from({ length: 50 }, () => shared.run());
    expect(runs).toBe(1);
    ends[0]?.();
    await first;
    await new Promise((resolve) => setImmediate(resolve));
    expect(runs).toBe(2);
    ends[1]?.();
    await Promise.all(others);
    expect(runs).toBe(2);
  });

  it("goes on after a run that failed", async () => {
    let runs = 0;
    const shared = new SharedRun(async () => {
      runs += 1;
      if (runs === 1) {
        throw new Error("not this time");
      }
    });
    const [first, second] = [shared.run(), shared.run()];
    await expect(first).rejects.toThrow("not this time");
    await second;
    expect(runs).toBe(2);
  });
});
