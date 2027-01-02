import { connect } from "node:net";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createErrorHandler } from "./index";

let logged: Array<{ level: number; msg: string }>;
let arrived: Promise<void>;
let answered: Promise<number>;
let server: ReturnType<typeof serve>;
let port: number;

beforeEach(async () => {
  logged = [];
  const logger = pino({ level: "info" }, { write: (line: string) => logged.push(JSON.parse(line)) });
  let arrive = () => {};
  arrived = new Promise((resolve) => {
    arrive = resolve;
  });
  let answer: (status: number) => void = () => {};
  answered = new Promise((resolve) => {
    answer = resolve;
  });

  const app = new Hono();
  app.onError(createErrorHandler(logger));
  app.use(async (c, next) => {
    arrive();
    await next();
    answer(c.res.status);
  });
  app.post("/whole", async (c) => c.text(String((await c.req.arrayBuffer()).byteLength)));
  app.post("/elsewhere", async (c) => {
    await c.req.arrayBuffer();
    throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
  });
  port = await new Promise<number>((resolve) => {
    server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, (info) => resolve(info.port));
  });
});

afterEach(() => {
  server.close();
});

describe("an unexpected failure", () => {
  it("is not logged when it is the sender who left before the end", async () => {
    const socket = connect(port, "127.0.0.1");
    socket.write("POST /whole HTTP/1.1\r\nHost: panel\r\nContent-Length: 1000\r\n\r\nonly the start");
    // Any sooner, and a slow machine never hears of it.
    await arrived;
    socket.destroy();

    expect(await answered).toBe(400);
    expect(logged).toEqual([]);
  });

  it("is logged when the line that broke is another one", async () => {
    const response = await fetch(`http://127.0.0.1:${port}/elsewhere`, { method: "POST", body: "all of it" });

    expect(response.status).toBe(500);
    expect(logged).toEqual([expect.objectContaining({ level: 50, msg: "Unhandled error" })]);
  });
});
