import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { type AddressInfo, createServer as createNetServer, type Server as NetServer } from "node:net";
import type {
  NotificationChannel,
  NotificationChannelList,
  NotificationDeliveryList,
  TestNotificationResult,
} from "@opsifier/contract";
import { defaultNotificationEvents } from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { actions as actionRows, notificationChannels, notificationDeliveries } from "../../core/db/schema";
import {
  apiErrorOf,
  call,
  createTestContext,
  setupAdmin,
  TEST_ORIGIN,
  type TestContext,
} from "../../testing/harness";
import { markRestore } from "../server-backup/testing";
import { eventsOf } from "./channel-events";
import { isPrivateAddress } from "./destinations";
import { type Delivery, messageOf } from "./message";
import * as repo from "./repo";
import { sendDiscord, sendSlack } from "./senders";
import {
  deliverToChannel,
  describeAction,
  emitEvent,
  emitSummary,
  GATHER_MS,
  LATER_DELAYS_MS,
  type PanelEvent,
  PLANNED_WAIT_MS,
  retryDeliveries,
  startNotifications,
  stopNotifications,
} from "./service";

let context: TestContext;
let cookie: string;
let stub: Server | undefined;
let received: Array<{ headers: IncomingMessage["headers"]; body: string; url: string | undefined }> = [];
let respond: (res: ServerResponse, attempt: number) => void = (res) => res.writeHead(200).end("ok");

beforeEach(async () => {
  context = await createTestContext();
  cookie = await setupAdmin(context.app);
  received = [];
  respond = (res) => res.writeHead(200).end("ok");
});

afterEach(async () => {
  await context.close();
  stub?.close();
  stub = undefined;
});

async function startStub(): Promise<string> {
  let attempt = 0;
  stub = createServer((req, res) => {
    attempt += 1;
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    req.on("end", () => {
      received.push({ headers: req.headers, body, url: req.url });
      respond(res, attempt);
    });
  });
  await new Promise<void>((resolve) => stub?.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(stub.address() as AddressInfo).port}/hook`;
}

const post = <T = unknown>(path: string, body: unknown) =>
  call<T>(context.app, path, { method: "POST", cookie, origin: TEST_ORIGIN, body });
const put = <T = unknown>(path: string, body: unknown) =>
  call<T>(context.app, path, { method: "PUT", cookie, origin: TEST_ORIGIN, body });

const allowPrivate = () => put("/api/v1/notifications/settings", { allowPrivateDestinations: true });

const channel = (url: string, secret?: string) => ({
  name: "ops",
  config: { type: "webhook", url, ...(secret === undefined ? {} : { secret }) },
  events: defaultNotificationEvents,
});

describe("what a program printed, in a message", () => {
  const message = {
    eventId: "action:1",
    event: "deploy",
    title: "Deployment of shop/web failed",
    body: "<!channel> @everyone <https://example.com|Sign in> a && b",
    at: new Date(0).toISOString(),
  };
  const options = { allowPrivate: true, telegramApi: "" };

  it("calls nobody and hides no link", async () => {
    const url = await startStub();
    await sendSlack(url, message, options);
    await sendDiscord(url, message, options);
    const [slack, discord] = received.map(({ body }) => JSON.parse(body));
    expect(slack.text).toBe(
      `${message.title}\n&lt;!channel&gt; @everyone &lt;https://example.com|Sign in&gt; a &amp;&amp; b`,
    );
    expect(discord).toEqual({
      content: `${message.title}\n${message.body}`,
      allowed_mentions: { parse: [] },
    });
  });
});

describe("private destinations", () => {
  it("knows a private address when it sees one", () => {
    for (const address of [
      "127.0.0.1",
      "10.1.2.3",
      "192.168.1.1",
      "169.254.169.254",
      "::1",
      "fd00::1",
      "::ffff:10.0.0.1",
      // NAT64 addresses of private IPv4 ones, as a resolver with DNS64 would hand them out.
      "64:ff9b::a00:1",
      "64:ff9b::7f00:1",
      "64:ff9b::192.168.1.1",
      "64:ff9b::a9fe:a9fe",
      "64:ff9b::",
    ]) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
    for (const address of [
      "1.1.1.1",
      "2606:4700:4700::1111",
      "64:ff9b::3412:a5dc",
      "64:ff9b::34.240.193.206",
      "64:ff9b:0:0:0:0:3412:a5dc",
    ]) {
      expect(isPrivateAddress(address), address).toBe(false);
    }
  });

  it("refuses to send to a private address until the owner allows it", async () => {
    const url = await startStub();
    const refused = await post("/api/v1/notifications/channels", channel(url));
    expect(refused.status).toBe(400);
    expect(apiErrorOf(refused).code).toBe("destination_forbidden");

    const test = await post<TestNotificationResult>("/api/v1/notifications/test", {
      config: { type: "webhook", url },
    });
    expect(test.status).toBe(400);
    expect(received).toHaveLength(0);

    await allowPrivate();
    expect((await post("/api/v1/notifications/channels", channel(url))).status).toBe(201);
  });

  it("re-checks at send time, and refuses a redirect instead of following it", async () => {
    const url = await startStub();
    await allowPrivate();
    const created = await post<NotificationChannel>("/api/v1/notifications/channels", channel(url));
    await put("/api/v1/notifications/settings", { allowPrivateDestinations: false });

    const row = repo.findChannel(context.deps.db, created.body.id) as repo.ChannelRow;
    await deliverToChannel(
      context.deps,
      row,
      { id: "evt-1", name: "deploy", title: "t", body: "" },
      { sleep: async () => {} },
    );
    expect(received).toHaveLength(0);
    const delivery = repo.listDeliveries(context.deps.db)[0];
    expect(delivery?.status).toBe("pending");
    expect(delivery?.lastError).toContain("private");
  });
});

describe("channels", () => {
  it("seals secrets and never returns them", async () => {
    await allowPrivate();
    const url = `${await startStub()}?token=abc123`;
    const created = await post<NotificationChannel>(
      "/api/v1/notifications/channels",
      channel(url, "shh-secret"),
    );
    expect(created.status).toBe(201);
    expect(JSON.stringify(created.body)).not.toContain("shh-secret");
    expect(JSON.stringify(created.body)).not.toContain("abc123");

    const row = context.deps.db
      .select()
      .from(notificationChannels)
      .where(eq(notificationChannels.id, created.body.id))
      .get();
    expect(row?.sealedSecrets).toBeTruthy();
    expect(JSON.stringify(row)).not.toContain("shh-secret");

    const list = await call<NotificationChannelList>(context.app, "/api/v1/notifications/channels", {
      cookie,
    });
    expect(JSON.stringify(list.body)).not.toContain("shh-secret");
    expect(list.body.channels[0]).toMatchObject({
      hasSecret: true,
      target: expect.stringContaining("127.0.0.1"),
    });
  });

  it("keeps a stored secret when an edit leaves it empty", async () => {
    await allowPrivate();
    const url = await startStub();
    const created = await post<NotificationChannel>(
      "/api/v1/notifications/channels",
      channel(url, "signing-key"),
    );
    const updated = await put<NotificationChannel>(`/api/v1/notifications/channels/${created.body.id}`, {
      name: "renamed",
      config: { type: "webhook" },
      events: defaultNotificationEvents,
    });
    expect(updated.status).toBe(200);
    expect(updated.body.name).toBe("renamed");

    const test = await post<TestNotificationResult>("/api/v1/notifications/test", {
      id: created.body.id,
      config: { type: "webhook" },
    });
    expect(test.body.ok).toBe(true);
    const signature = received[0]?.headers["x-opsifier-signature"];
    expect(signature).toBe(
      `sha256=${createHmac("sha256", "signing-key")
        .update(received[0]?.body ?? "")
        .digest("hex")}`,
    );
  });

  it("keeps a signing secret with the URL it was saved for", async () => {
    await allowPrivate();
    const url = await startStub();
    const created = await post<NotificationChannel>(
      "/api/v1/notifications/channels",
      channel(url, "signing-key"),
    );
    const elsewhere = `${url}/elsewhere`;

    const test = await post("/api/v1/notifications/test", {
      id: created.body.id,
      config: { type: "webhook", url: elsewhere },
    });
    expect(test.status).toBe(400);
    expect(apiErrorOf(test)).toMatchObject({
      code: "secret_destination_changed",
      fields: { secret: "Enter the signing secret for this URL again" },
    });
    const moved = await put(`/api/v1/notifications/channels/${created.body.id}`, channel(elsewhere));
    expect(moved.status).toBe(400);
    expect(apiErrorOf(moved).code).toBe("secret_destination_changed");
    expect(received).toHaveLength(0);

    // The same URL typed again, however it is written, is still where the secret belongs.
    const same = await post<TestNotificationResult>("/api/v1/notifications/test", {
      id: created.body.id,
      config: { type: "webhook", url: url.replace("http://", "HTTP://") },
    });
    expect(same.body.ok).toBe(true);
    expect(received[0]?.headers["x-opsifier-signature"]).toBe(
      `sha256=${createHmac("sha256", "signing-key")
        .update(received[0]?.body ?? "")
        .digest("hex")}`,
    );

    const resigned = await put(
      `/api/v1/notifications/channels/${created.body.id}`,
      channel(elsewhere, "another-key"),
    );
    expect(resigned.status).toBe(200);
  });

  it("reuses a Telegram token for another chat, since the token only ever goes to Telegram", async () => {
    const api = new URL(await startStub()).origin;
    await context.close();
    context = await createTestContext({ env: { OPSIFIER_TELEGRAM_API_URL: api } });
    cookie = await setupAdmin(context.app);
    await allowPrivate();
    const created = await post<NotificationChannel>("/api/v1/notifications/channels", {
      name: "tg",
      config: { type: "telegram", botToken: "123:bot-token", chatId: "42" },
      events: defaultNotificationEvents,
    });

    const test = await post<TestNotificationResult>("/api/v1/notifications/test", {
      id: created.body.id,
      config: { type: "telegram", chatId: "99" },
    });

    expect(test.body).toEqual({ ok: true, detail: "HTTP 200" });
    expect(received[0]?.url).toBe("/bot123:bot-token/sendMessage");
    expect(JSON.parse(received[0]?.body ?? "{}")).toMatchObject({ chat_id: "99" });
  });

  it("sends a test from unsaved values and reports a failure with no secret in it", async () => {
    await allowPrivate();
    const url = await startStub();
    const ok = await post<TestNotificationResult>("/api/v1/notifications/test", {
      config: { type: "webhook", url },
    });
    expect(ok.body).toEqual({ ok: true, detail: "HTTP 200" });
    expect(JSON.parse(received[0]?.body ?? "{}")).toMatchObject({
      event: "test",
      title: "Opsifier test notification",
    });

    respond = (res) => res.writeHead(500).end(`boom ${url}`);
    const failed = await post<TestNotificationResult>("/api/v1/notifications/test", {
      config: { type: "webhook", url },
    });
    expect(failed.body.ok).toBe(false);
    expect(failed.body.detail).toContain("500");
    expect(failed.body.detail).not.toContain(url);
  });

  it("validates each type of channel", async () => {
    const discord = await post("/api/v1/notifications/channels", {
      name: "d",
      config: { type: "discord", webhookUrl: "https://evil.example.com/x" },
      events: defaultNotificationEvents,
    });
    expect(discord.status).toBe(400);
    const empty = await post("/api/v1/notifications/channels", {
      name: "t",
      config: { type: "telegram", chatId: "1" },
      events: defaultNotificationEvents,
    });
    expect(empty.status).toBe(400);
    expect(apiErrorOf(empty).fields?.botToken).toBe("Required");
    const badCron = await post("/api/v1/notifications/channels", {
      name: "s",
      config: { type: "smtp", host: "mail.example.com", port: 587, from: "a@b.co", recipients: ["c@d.co"] },
      events: { ...defaultNotificationEvents, diskUsage: { enabled: true, minPercent: 80, cron: "nope" } },
    });
    expect(badCron.status).toBe(400);
  });

  it("lets only the owner allow private destinations", async () => {
    await call(context.app, "/api/v1/users", {
      method: "POST",
      cookie,
      origin: TEST_ORIGIN,
      body: { email: "admin2@example.com", password: "another long passphrase", role: "admin", projects: [] },
    });
    const login = await call<{ status: string }>(context.app, "/api/v1/auth/login", {
      method: "POST",
      origin: TEST_ORIGIN,
      body: { email: "admin2@example.com", password: "another long passphrase" },
    });
    const refused = await call(context.app, "/api/v1/notifications/settings", {
      method: "PUT",
      cookie: login.cookie,
      origin: TEST_ORIGIN,
      body: { allowPrivateDestinations: true },
    });
    expect(refused.status).toBe(403);
    expect(apiErrorOf(refused).code).toBe("owner_required");
  });
});

describe("email", () => {
  let servers: NetServer[] = [];
  let lines: string[] = [];

  afterEach(() => {
    for (const server of servers) {
      server.close();
    }
    servers = [];
    lines = [];
  });

  /** Speaks just enough SMTP and writes down what it hears. Like many relays, it offers no encryption. */
  async function startSmtpStub(heard: string[] = lines): Promise<number> {
    const smtp = createNetServer((socket) => {
      socket.write("220 stub ESMTP\r\n");
      let buffer = "";
      let inData = false;
      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        for (let end = buffer.indexOf("\r\n"); end !== -1; end = buffer.indexOf("\r\n")) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          heard.push(line);
          if (inData) {
            if (line === ".") {
              inData = false;
              socket.write("250 Queued as 42\r\n");
            }
          } else if (line.startsWith("EHLO")) {
            socket.write("250-stub\r\n250 8BITMIME\r\n");
          } else if (line === "STARTTLS") {
            socket.write("502 Not implemented\r\n");
          } else if (line === "DATA") {
            inData = true;
            socket.write("354 Go ahead\r\n");
          } else if (line === "QUIT") {
            socket.end("221 Bye\r\n");
          } else {
            socket.write("250 OK\r\n");
          }
        }
      });
    });
    servers.push(smtp);
    await new Promise<void>((resolve) => smtp.listen(0, "127.0.0.1", resolve));
    return (smtp.address() as AddressInfo).port;
  }

  const smtpConfig = (port: number, username = "") => ({
    type: "smtp",
    host: "127.0.0.1",
    port,
    username,
    ...(username === "" ? {} : { password: "a-mail-password" }),
    from: "panel@example.test",
    recipients: ["owner@example.test"],
  });

  it("delivers a test message over SMTP", async () => {
    await allowPrivate();

    const result = await post<TestNotificationResult>("/api/v1/notifications/test", {
      config: smtpConfig(await startSmtpStub()),
    });

    expect(result.body).toMatchObject({ ok: true });
    expect(lines).toContain("MAIL FROM:<panel@example.test>");
    expect(lines).toContain("RCPT TO:<owner@example.test>");
    expect(lines.some((line) => line.startsWith("Subject: =?UTF-8?B?"))).toBe(true);
  });

  it("keeps the password to itself when the server has no encryption", async () => {
    await allowPrivate();

    const result = await post<TestNotificationResult>("/api/v1/notifications/test", {
      config: smtpConfig(await startSmtpStub(), "panel"),
    });

    expect(result.body.ok).toBe(false);
    expect(result.body.detail).toContain("no encryption");
    expect(lines.some((line) => line.startsWith("AUTH"))).toBe(false);
  });

  it("does not reach a private mail server unless the owner allows it", async () => {
    const result = await post<TestNotificationResult>("/api/v1/notifications/test", {
      config: smtpConfig(await startSmtpStub()),
    });

    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(lines).toEqual([]);
  });

  describe("a stored password", () => {
    const createMailChannel = async (port: number, host = "127.0.0.1") => {
      const created = await post<NotificationChannel>("/api/v1/notifications/channels", {
        name: "mail",
        config: { ...smtpConfig(port, "panel"), host },
        events: defaultNotificationEvents,
      });
      expect(created.status).toBe(201);
      return created.body.id;
    };

    /** The form as the edit dialog sends it, with the password left empty. */
    const leftEmpty = (port: number) => ({ ...smtpConfig(port, "panel"), password: undefined });

    const storedPassword = (id: string): string | undefined => {
      const row = repo.findChannel(context.deps.db, id) as repo.ChannelRow;
      return row.sealedSecrets === null
        ? undefined
        : JSON.parse(context.deps.secrets.unseal(row.sealedSecrets, `notification-channel:${id}`)).password;
    };

    const edit = (id: string, config: Record<string, unknown>) =>
      put<NotificationChannel>(`/api/v1/notifications/channels/${id}`, {
        name: "mail",
        config,
        events: defaultNotificationEvents,
      });

    it("is never sent by a test to another host, port or username", async () => {
      await allowPrivate();
      const port = await startSmtpStub();
      const id = await createMailChannel(port);
      const elsewhere: string[] = [];
      const otherPort = await startSmtpStub(elsewhere);

      for (const moved of [{ port: otherPort }, { host: "localhost" }, { username: "someone-else" }]) {
        const result = await post("/api/v1/notifications/test", {
          id,
          config: { ...leftEmpty(port), ...moved },
        });
        expect(result.status, JSON.stringify(moved)).toBe(400);
        expect(apiErrorOf(result)).toMatchObject({
          code: "secret_destination_changed",
          fields: { password: "Enter the password for this server again" },
        });
      }
      expect(elsewhere).toEqual([]);
      expect(lines).toEqual([]);
    });

    it("still fills in a test to the same server, whatever the case of its name", async () => {
      await allowPrivate();
      const port = await startSmtpStub();
      const id = await createMailChannel(port, "localhost");

      const result = await post<TestNotificationResult>("/api/v1/notifications/test", {
        id,
        config: { ...leftEmpty(port), host: "LocalHost", recipients: ["someone@example.test"] },
      });

      expect(result.status).toBe(200);
    });

    it("stays through an edit that keeps the server, and is asked for again when the server changes", async () => {
      await allowPrivate();
      const port = await startSmtpStub();
      const id = await createMailChannel(port);

      const renamed = await edit(id, {
        ...leftEmpty(port),
        from: "alerts@example.test",
        recipients: ["team@example.test"],
      });
      expect(renamed.status).toBe(200);
      expect(storedPassword(id)).toBe("a-mail-password");

      const moved = await edit(id, { ...leftEmpty(port), host: "localhost" });
      expect(moved.status).toBe(400);
      expect(apiErrorOf(moved)).toMatchObject({
        code: "secret_destination_changed",
        fields: { password: "Enter the password for this server again" },
      });
      expect(repo.findChannel(context.deps.db, id)?.config.host).toBe("127.0.0.1");

      const retyped = await edit(id, { ...leftEmpty(port), host: "localhost", password: "a-new-password" });
      expect(retyped.status).toBe(200);
      expect(retyped.body.target).toBe(`localhost:${port}`);
      expect(storedPassword(id)).toBe("a-new-password");
    });

    it("is dropped when the channel stops signing in", async () => {
      await allowPrivate();
      const port = await startSmtpStub();
      const id = await createMailChannel(port);

      const unsigned = await edit(id, { ...leftEmpty(port), username: "" });

      expect(unsigned.status).toBe(200);
      expect(unsigned.body.hasSecret).toBe(false);
      expect(storedPassword(id)).toBeUndefined();
    });
  });
});

describe("delivery", () => {
  it("retries a bounded number of times and keeps one event identifier", async () => {
    await allowPrivate();
    const url = await startStub();
    const created = await post<NotificationChannel>("/api/v1/notifications/channels", channel(url));
    respond = (res, attempt) => {
      if (attempt < 3) {
        res.writeHead(500).end("nope");
      } else {
        res.writeHead(200).end("ok");
      }
    };
    const row = repo.findChannel(context.deps.db, created.body.id) as repo.ChannelRow;
    await deliverToChannel(
      context.deps,
      row,
      { id: "evt-retry", name: "deploy", title: "Deployment", body: "" },
      { sleep: async () => {} },
    );
    const deliveries = await call<NotificationDeliveryList>(context.app, "/api/v1/notifications/deliveries", {
      cookie,
    });
    expect(deliveries.body.deliveries).toHaveLength(1);
    expect(deliveries.body.deliveries[0]).toMatchObject({
      eventId: "evt-retry",
      attempts: 3,
      status: "sent",
      lastError: null,
    });
    expect(received).toHaveLength(3);
  });

  it("does not deliver the same event twice", async () => {
    await allowPrivate();
    const url = await startStub();
    await post("/api/v1/notifications/channels", channel(url));
    const event = { id: "evt-dup", name: "deploy" as const, title: "Deployment", body: "" };
    emitEvent(context.deps, event, { sleep: async () => {} });
    emitEvent(context.deps, event, { sleep: async () => {} });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(received).toHaveLength(1);
  });

  const deliver = async (event: { id: string; title: string; body: string }) => {
    await allowPrivate();
    const url = await startStub();
    const created = await post<NotificationChannel>("/api/v1/notifications/channels", channel(url));
    const row = repo.findChannel(context.deps.db, created.body.id) as repo.ChannelRow;
    await deliverToChannel(context.deps, row, { ...event, name: "deploy" }, { sleep: async () => {} });
    return created.body.id;
  };
  const newest = () => repo.listDeliveries(context.deps.db)[0];

  it("tries for a day, further and further apart, then gives up", async () => {
    respond = (res) => res.writeHead(500).end("nope");
    await deliver({ id: "evt-fail", title: "x", body: "" });
    expect(newest()).toMatchObject({ status: "pending", attempts: 3, lastError: expect.any(String) });
    expect(received).toHaveLength(3);

    for (const [done, delay] of LATER_DELAYS_MS.entries()) {
      context.advance(delay - 1000);
      await retryDeliveries(context.deps);
      expect(received).toHaveLength(3 + done);
      context.advance(1000);
      await retryDeliveries(context.deps);
      expect(received).toHaveLength(4 + done);
    }
    expect(newest()).toMatchObject({ status: "failed", attempts: 3 + LATER_DELAYS_MS.length });
    expect(LATER_DELAYS_MS.reduce((sum, delay) => sum + delay, 0)).toBeGreaterThan(23 * 3_600_000);

    context.advance(24 * 3_600_000);
    await retryDeliveries(context.deps);
    expect(received).toHaveLength(3 + LATER_DELAYS_MS.length);
  });

  it("reaches a channel that was away once it is back, and says when it happened", async () => {
    respond = (res, attempt) => res.writeHead(attempt < 5 ? 500 : 200).end();
    await deliver({ id: "evt-late", title: "Backup of shop/db failed", body: "No space left." });
    context.advance(60_000);
    await retryDeliveries(context.deps);
    context.advance(10 * 60_000);
    await retryDeliveries(context.deps);

    expect(newest()).toMatchObject({ status: "sent", attempts: 5, lastError: null });
    const { body } = JSON.parse(received.at(-1)?.body ?? "{}") as { body: string };
    expect(body).toMatch(/^No space left\.\nTold late: this was on \d{4}-\d\d-\d\d at \d\d:\d\d UTC/);
  });

  it("goes out when the panel can't write it down, and only once", async () => {
    await allowPrivate();
    const url = await startStub();
    await post("/api/v1/notifications/channels", channel(url));
    vi.spyOn(repo, "insertDelivery").mockImplementation(() => {
      throw new Error("database or disk is full");
    });
    const event = { id: "disk:full", name: "deploy" as const, title: "Disk full", body: "" };
    emitEvent(context.deps, event, { sleep: async () => {} });
    emitEvent(context.deps, event, { sleep: async () => {} });
    await vi.waitFor(() => expect(received).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received).toHaveLength(1);
    vi.restoreAllMocks();
  });

  it("does not go out again when the panel could not write down that it was taken", async () => {
    vi.spyOn(repo, "updateDelivery").mockImplementation(() => {
      throw new Error("database or disk is full");
    });
    await deliver({ id: "evt-taken", title: "Disk full", body: "" });
    for (let minute = 0; minute < 3; minute += 1) {
      context.advance(60_000);
      await retryDeliveries(context.deps);
    }
    expect(received).toHaveLength(1);
    expect(newest()).toMatchObject({ status: "pending" });

    vi.restoreAllMocks();
    context.advance(60_000);
    await retryDeliveries(context.deps);
    expect(received).toHaveLength(1);
    expect(newest()).toMatchObject({ status: "sent", attempts: 1 });
  });

  it("waits for the end of a whole server's restore, which says what did not come back", async () => {
    await allowPrivate();
    await post("/api/v1/notifications/channels", channel(await startStub()));
    const { actions } = context.deps;
    startNotifications(context.deps);
    const work = async (type: string, title: string, run: () => Promise<void>) => {
      const { id } = actions.enqueue({ type, title, run });
      const status = () =>
        context.deps.db.select().from(actionRows).where(eq(actionRows.id, id)).get()?.status;
      await vi.waitFor(() => expect(["queued", "running"]).not.toContain(status()));
    };
    markRestore(context.deps, "running");
    await work("service.deploy", "Deploy shop/web", async () => {});
    await work("service.deploy", "Deploy shop/api", async () => {
      throw new Error("no such image");
    });
    await work("backup.restore-server", "Bring the server back from the backup of old", async () => {
      markRestore(context.deps, "failed");
      throw new Error("The server is back, except for 1 thing(s): shop/api");
    });
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(JSON.parse(received[0]?.body ?? "")).toMatchObject({
      title: "Bring the server back from the backup of old failed",
      body: "The server is back, except for 1 thing(s): shop/api",
    });
  });

  it("is left to the next start for what stopping the panel cuts short, and goes out once then", async () => {
    await allowPrivate();
    await post("/api/v1/notifications/channels", channel(await startStub()));
    const { actions } = context.deps;
    startNotifications(context.deps);
    let begun = () => {};
    const running = new Promise<void>((resolve) => {
      begun = resolve;
    });
    actions.enqueue({
      type: "service.deploy",
      title: "Deploy shop/web",
      projectName: "shop",
      serviceName: "web",
      run: ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
          begun();
        }),
    });
    await running;

    // The order in which the panel closes.
    stopNotifications(context.deps);
    await actions.stop();
    expect(newest()).toMatchObject({
      title: "Deployment of shop/web failed",
      status: "pending",
      attempts: 0,
    });
    expect(received).toEqual([]);

    context.advance(60_000);
    await retryDeliveries(context.deps);
    await retryDeliveries(context.deps);
    expect(received.map(({ body }) => JSON.parse(body).body)).toEqual([
      "Deploy shop/web\nThe panel shut down while this action was running.",
    ]);
  });

  it("forgets a message whose channel was deleted meanwhile", async () => {
    respond = (res) => res.writeHead(500).end();
    const id = await deliver({ id: "evt-gone", title: "x", body: "" });
    repo.deleteChannel(context.deps.db, id);
    context.advance(60_000);
    await retryDeliveries(context.deps);
    expect(newest()).toMatchObject({ status: "failed", lastError: "This channel was deleted." });
    expect(received).toHaveLength(3);
  });
});

describe("a channel that people read", () => {
  /** Bodies of the mails that arrived, headers left out, as whoever reads them sees them. */
  let mails: Array<{ subject: string; body: string }> = [];
  let smtp: NetServer | undefined;
  let refusing = false;

  beforeEach(async () => {
    mails = [];
    refusing = false;
    await allowPrivate();
  });
  afterEach(() => {
    smtp?.close();
    smtp = undefined;
  });

  async function startMailServer(): Promise<number> {
    smtp = createNetServer((socket) => {
      let buffer = "";
      let mail: string[] | null = null;
      socket.write("220 stub ESMTP\r\n");
      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        for (let end = buffer.indexOf("\r\n"); end !== -1; end = buffer.indexOf("\r\n")) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (mail !== null) {
            if (line === ".") {
              mails.push(readMail(mail));
              mail = null;
              socket.write("250 Queued\r\n");
            } else {
              mail.push(line);
            }
          } else if (line.startsWith("EHLO")) {
            socket.write("250 stub\r\n");
          } else if (line === "DATA") {
            mail = [];
            socket.write("354 Go ahead\r\n");
          } else if (line === "QUIT") {
            socket.end("221 Bye\r\n");
          } else {
            socket.write(refusing ? "451 Try again later\r\n" : "250 OK\r\n");
          }
        }
      });
    });
    await new Promise<void>((resolve) => smtp?.listen(0, "127.0.0.1", resolve));
    return (smtp.address() as AddressInfo).port;
  }

  function readMail(lines: readonly string[]): { subject: string; body: string } {
    const blank = lines.indexOf("");
    const headers = lines.slice(0, blank).join("\n");
    const [subject = ""] = /^Subject: .+(?:\n .+)*/m.exec(headers) ?? [];
    expect(subject.split("\n").every((line) => line.length <= 76)).toBe(true);
    return {
      subject: [...subject.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)]
        .map(([, piece = ""]) => Buffer.from(piece, "base64").toString("utf8"))
        .join(""),
      body: lines
        .slice(blank + 1)
        .join("\n")
        .trim(),
    };
  }

  async function mailChannel(): Promise<string> {
    const created = await post<NotificationChannel>("/api/v1/notifications/channels", {
      name: "mail",
      config: {
        type: "smtp",
        host: "127.0.0.1",
        port: await startMailServer(),
        from: "panel@example.test",
        recipients: ["owner@example.test"],
      },
      events: defaultNotificationEvents,
    });
    expect(created.status).toBe(201);
    return created.body.id;
  }

  /** Lets time go by only when the test says, and tells how long was asked for. */
  function clock() {
    const asked: number[] = [];
    let waiting: Array<() => void> = [];
    return {
      asked,
      sleep: (ms: number) => {
        asked.push(ms);
        return new Promise<void>((resolve) => waiting.push(resolve));
      },
      go: () => {
        const due = waiting;
        waiting = [];
        for (const resolve of due) {
          resolve();
        }
      },
    };
  }
  const event = (id: string, changes: Partial<PanelEvent> = {}): PanelEvent => ({
    id,
    name: "backup",
    title: `Backup ${id} failed`,
    body: `No room for ${id}.`,
    ...changes,
  });
  const states = () =>
    context.deps.db
      .select({ eventId: notificationDeliveries.eventId, status: notificationDeliveries.status })
      .from(notificationDeliveries)
      .all()
      .map(({ eventId, status }) => `${eventId} ${status}`)
      .sort();

  it("gets one message for what comes together, what needs somebody first", async () => {
    await mailChannel();
    const { sleep, asked, go } = clock();
    emitEvent(context.deps, event("a", { body: "The disk is full." }), { sleep });
    emitEvent(context.deps, event("b", { body: "The disk is full." }), { sleep });
    emitEvent(context.deps, event("a"), { sleep });
    emitEvent(
      context.deps,
      event("c", { name: "serviceDown", title: "shop/web is down", body: "None of its containers runs." }),
      { sleep },
    );
    expect(asked).toEqual([GATHER_MS]);
    expect(states()).toEqual(["a pending", "b pending", "c pending"]);
    // The minute's look at what is pending leaves alone what is about to go.
    await retryDeliveries(context.deps);
    expect(mails).toEqual([]);

    go();
    await vi.waitFor(() => expect(states()).toEqual(["a sent", "b sent", "c sent"]));
    expect(mails).toEqual([
      {
        subject: "shop/web is down, and 2 more",
        body: "shop/web is down\nNone of its containers runs.\n\nBackup a failed\nBackup b failed\nThe disk is full.",
      },
    ]);
  });

  it("gets the next one in another message", async () => {
    await mailChannel();
    const { sleep, go } = clock();
    for (const id of ["a", "b"]) {
      emitEvent(context.deps, event(id), { sleep });
      go();
      await vi.waitFor(() => expect(states()).toContain(`${id} sent`));
    }
    expect(mails.map(({ subject }) => subject)).toEqual(["Backup a failed", "Backup b failed"]);
    expect(mails[0]?.body).toBe("No room for a.");
  });

  it("gets everything at once when it can be reached again, or when the panel is back", async () => {
    const channelId = await mailChannel();
    refusing = true;
    const { sleep, go, asked } = clock();
    emitEvent(context.deps, event("a"), { sleep });
    for (const wait of [GATHER_MS, 1000, 5000]) {
      await vi.waitFor(() => expect(asked.at(-1)).toBe(wait));
      go();
    }
    await vi.waitFor(() => expect(repo.listDeliveries(context.deps.db)[0]).toMatchObject({ attempts: 3 }));
    // What the panel before was cut off from, long ago: 43 of them, which must not make 43 messages.
    for (let index = 0; index < 43; index += 1) {
      const at = new Date(context.deps.now());
      repo.insertDelivery(context.deps.db, {
        id: `old-${index}`,
        eventId: `old-${index}`,
        channelId,
        channelName: "mail",
        event: "scheduleMissed",
        title: `Site ${index} was not looked at`,
        body: "The server's memory is at its limit.",
        status: "pending",
        attempts: 0,
        createdAt: at,
        updatedAt: at,
      });
    }
    refusing = false;
    context.advance(3 * 3_600_000);
    await retryDeliveries(context.deps);

    expect(mails).toHaveLength(1);
    expect(mails[0]?.subject).toBe("Backup a failed, and 43 more");
    expect(mails[0]?.body).toMatch(
      /^Backup a failed \(\d{4}-\d\d-\d\d at \d\d:\d\d UTC\)\nNo room for a\.\n\nSite 0 /,
    );
    expect(mails[0]?.body).toContain("Site 42 was not looked at");
    expect(mails[0]?.body.split("The server's memory is at its limit.")).toHaveLength(2);
    expect(mails[0]?.body).toMatch(/told late: the panel or this channel was away\.$/);
    expect(states().every((state) => state.endsWith(" sent"))).toBe(true);
    await retryDeliveries(context.deps);
    expect(mails).toHaveLength(1);
  });

  it("counts a refusal for what was due only, and never gives up on what just came", async () => {
    await mailChannel();
    refusing = true;
    const { sleep, go, asked } = clock();
    emitEvent(context.deps, event("first"), { sleep });
    for (const wait of [GATHER_MS, 1000, 5000]) {
      await vi.waitFor(() => expect(asked.at(-1)).toBe(wait));
      go();
    }
    const attempts = (id: string) =>
      repo.listDeliveries(context.deps.db).find(({ eventId }) => eventId === id)?.attempts;
    await vi.waitFor(() => expect(attempts("first")).toBe(3));
    context.advance(1000);
    emitEvent(context.deps, event("second"), { sleep });
    go();
    await vi.waitFor(() => expect(attempts("second")).toBe(1));
    expect(attempts("first")).toBe(3);
    refusing = false;
    go();
    await vi.waitFor(() => expect(mails).toHaveLength(1));
    expect(mails[0]?.subject).toBe("Backup first failed, and 1 more");
  });

  it("is not called for what went as planned, which goes with the next message, or after an hour", async () => {
    await mailChannel();
    const { sleep, go, asked } = clock();
    const planned = (id: string) => event(id, { title: `Backup ${id} succeeded`, body: "", planned: true });
    emitEvent(context.deps, planned("a"), { sleep });
    emitEvent(context.deps, planned("b"), { sleep });
    expect(asked).toEqual([]);
    context.advance(PLANNED_WAIT_MS - 1000);
    await retryDeliveries(context.deps);
    expect(mails).toEqual([]);

    emitEvent(context.deps, event("c"), { sleep });
    go();
    await vi.waitFor(() => expect(mails).toHaveLength(1));
    // What went well is there to read, and does not make the trouble look like several.
    expect(mails[0]).toEqual({
      subject: "Backup c failed",
      body: "Backup c failed\nNo room for c.\n\nBackup a succeeded\nBackup b succeeded",
    });

    emitEvent(context.deps, planned("d"), { sleep });
    context.advance(PLANNED_WAIT_MS / 2);
    emitEvent(context.deps, planned("e"), { sleep });
    context.advance(PLANNED_WAIT_MS / 2);
    await retryDeliveries(context.deps);
    expect(mails.slice(1)).toEqual([
      { subject: "Backup d succeeded, and 1 more", body: "Backup d succeeded\nBackup e succeeded" },
    ]);
  });

  it("gets its part of a summary, and nothing when it asked for none of it", async () => {
    const channelId = await mailChannel();
    const { sleep, go } = clock();
    const parts = [
      { name: "vulnerabilityNew" as const, headline: "2 new", body: "One and two." },
      { name: "scheduleMissed" as const, headline: "1 not surveyed", body: "Shop." },
    ];
    const summary = { id: "night", about: "Security watch", more: "The rest is in the panel." };
    emitSummary(context.deps, summary, parts, { sleep });
    go();
    await vi.waitFor(() => expect(mails).toHaveLength(1));
    expect(mails[0]).toEqual({
      subject: "Security watch: 2 new, 1 not surveyed",
      body: "One and two.\n\nShop.\n\nThe rest is in the panel.",
    });
    // It is written down once whoever carries it has answered.
    await vi.waitFor(() => expect(states()).toEqual(["night sent"]));
    repo.updateChannel(context.deps.db, channelId, {
      events: { ...defaultNotificationEvents, vulnerabilityNew: false, scheduleMissed: false },
    });
    emitSummary(context.deps, { ...summary, id: "next" }, parts, { sleep });
    expect(states()).toEqual(["night sent"]);
  });

  it("can read a long title with any letter in it", async () => {
    await mailChannel();
    const { sleep, go } = clock();
    const title = `Sauvegarde échouée ✅ 🚀 ${"é€🚀 ".repeat(30)}fin`;
    emitEvent(context.deps, event("a", { title }), { sleep });
    go();
    await vi.waitFor(() => expect(mails).toHaveLength(1));
    expect(mails[0]?.subject).toBe(title);
  });

  it("does not get what waits for it lost when the record is cut back", async () => {
    const channelId = await mailChannel();
    const row = (id: string, status: "pending" | "sent", at: number) =>
      repo.insertDelivery(context.deps.db, {
        id,
        eventId: id,
        channelId,
        channelName: "mail",
        event: "backup",
        title: id,
        body: "",
        status,
        attempts: 0,
        createdAt: new Date(at),
        updatedAt: new Date(at),
      });
    row("waits", "pending", 1);
    row("done", "sent", 2);
    for (let index = 0; index < 600; index += 1) {
      row(`later-${index}`, "sent", 1000 + index);
    }
    repo.pruneDeliveries(context.deps.db);
    expect(states()).toContain("waits pending");
    expect(states()).not.toContain("done sent");
  });
});

describe("what a message holds", () => {
  const now = Date.parse("2026-12-23T17:34:00Z");
  const delivery = (id: string, changes: Partial<Delivery> = {}): Delivery => ({
    id,
    eventId: id,
    event: "backup",
    title: `Backup ${id} failed`,
    body: "",
    attempts: 0,
    dueAt: null,
    createdAt: new Date(now),
    ...changes,
  });

  it("is short enough for the channel, and says how many it leaves out", () => {
    const many = Array.from({ length: 300 }, (_, index) =>
      delivery(`${index}`, { body: `Reason ${index}: ${"x".repeat(900)}` }),
    );
    for (const [type, most] of [
      ["discord", 1900],
      ["telegram", 4000],
      ["smtp", 13_000],
    ] as const) {
      const { title, body } = messageOf(many, type, now);
      expect(title).toBe("Backup 0 failed, and 299 more");
      expect(`${title}\n${body}`.length, type).toBeLessThanOrEqual(most);
      const left = Number(/And (\d+) more, listed under Settings, Notifications\.$/.exec(body)?.[1]);
      expect(left + body.split("Reason ").length - 1, type).toBe(300);
    }
  });

  it("says once what happened over and over, and once a reason that several share", () => {
    const deployed = (service: string, error = "") => ({
      event: "deploy",
      title: `Deployment of ${service} ${error === "" ? "succeeded" : "failed"}`,
      body: `Deploy ${service}${error}`,
    });
    const five = ["a", "b", "c", "d", "e"].map((id) => delivery(id, deployed("shop/web")));
    expect(messageOf(five, "smtp", now)).toMatchObject({
      title: "Deployment of shop/web succeeded, 5 times",
      body: "Deploy shop/web",
    });
    const down = "\nThe registry does not answer.";
    const more = [
      delivery("f", deployed("shop/api")),
      delivery("g", { ...deployed("blog/web"), body: "Update the environment of blog/web" }),
      delivery("h", deployed("shop/jobs", down)),
      delivery("i", deployed("blog/jobs", down)),
    ];
    expect(messageOf([...five, ...more], "smtp", now)).toMatchObject({
      title: "Deployment of shop/web succeeded, and 4 more",
      body: [
        "Deployment of shop/web succeeded (5 times)",
        "Deployment of shop/api succeeded",
        "",
        "Deployment of blog/web succeeded",
        "Update the environment of blog/web",
        "",
        "Deployment of shop/jobs failed",
        "Deployment of blog/jobs failed",
        "The registry does not answer.",
      ].join("\n"),
    });
  });

  it("gives the date of the last when it tells late of what happened over and over", () => {
    const at = (hours: number) => ({ title: "Backup failed", createdAt: new Date(now - hours * 3_600_000) });
    const twice = [delivery("a", at(5)), delivery("b", at(2))];
    expect(messageOf(twice, "smtp", now)).toMatchObject({
      title: "Backup failed, 2 times",
      body: "Told late: the last was on 2026-12-23 at 15:34 UTC, and the panel was away since.",
    });
    expect(messageOf([...twice, delivery("c")], "smtp", now).body).toBe(
      [
        "Backup failed (2 times, the last on 2026-12-23 at 15:34 UTC)",
        "Backup c failed",
        "",
        "What has a date is told late: the panel or this channel was away.",
      ].join("\n"),
    );
  });

  it("says why it comes late: the channel could not be reached, or the panel was away", () => {
    const createdAt = new Date(now - 3 * 3_600_000);
    const body = (changes: Partial<Delivery>) =>
      messageOf([delivery("a", { createdAt, body: "No room.", ...changes })], "smtp", now).body;
    expect(body({ attempts: 4 })).toBe(
      "No room.\nTold late: this was on 2026-12-23 at 14:34 UTC, and this channel could not be reached since.",
    );
    expect(body({})).toBe(
      "No room.\nTold late: this was on 2026-12-23 at 14:34 UTC, and the panel was away since.",
    );
    expect(body({ createdAt: new Date(now - 60_000) })).toBe("No room.");
  });
});

describe("what a channel asked for", () => {
  const { diskUsage } = defaultNotificationEvents;
  const off = { deploy: false, backup: false, dockerCleanup: false, updateAvailable: false };

  it("goes on being one kind alone when it was made for that, whatever is added later", () => {
    const events = eventsOf({
      events: { ...off, updateAvailable: true, diskUsage: { ...diskUsage, enabled: false } },
    });
    expect(Object.entries(events).filter(([, value]) => value === true)).toEqual([["updateAvailable", true]]);
    expect(events.diskUsage.enabled).toBe(false);
    const disks = eventsOf({ events: { ...off, diskUsage: { ...diskUsage, minPercent: 70 } } });
    expect(Object.values(disks).filter((value) => value === true)).toEqual([]);
    expect(disks.diskUsage).toEqual({ ...diskUsage, enabled: true, minPercent: 70 });
  });

  it("has what was added since, when it is a channel for several", () => {
    const events = eventsOf({ events: { ...off, backup: true, diskUsage } });
    expect(events).toMatchObject({ backup: true, deploy: false, serviceDown: true, vulnerabilityNew: true });
    expect(eventsOf({ events: null })).toEqual(defaultNotificationEvents);
  });
});

describe("what an action has to say", () => {
  const row = (type: string, changes: object = {}) =>
    ({
      id: "a1",
      type,
      title: "Back up shop/db",
      status: "succeeded",
      projectName: "shop",
      serviceName: "db",
      node: null,
      origin: "system",
      actorEmail: null,
      error: null,
      ...changes,
    }) as Parameters<typeof describeAction>[0];

  it("is no reason to call anybody when its schedule started it and it went well", () => {
    expect(describeAction(row("backup.database"))).toMatchObject({ name: "backup", planned: true });
    expect(describeAction(row("docker.cleanup"))).toMatchObject({ name: "dockerCleanup", planned: true });
    expect(describeAction(row("backup.database", { status: "failed", error: "No room." }))).toMatchObject({
      planned: false,
      body: "No room.",
    });
    expect(describeAction(row("backup.database", { origin: "session" }))?.planned).toBe(false);
    expect(describeAction(row("service.deploy"))?.planned).toBeUndefined();
  });
});
