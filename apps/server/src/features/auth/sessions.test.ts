import type { AccountSessionList, CliLoginSession, CliLoginStarted, CreatedApiKey } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  apiErrorOf,
  call,
  createTestContext,
  setupAdmin,
  signInMember,
  TEST_ORIGIN,
  TEST_PASSWORD,
  type TestContext,
} from "../../testing/harness";

let context: TestContext;
let cookie: string;

beforeEach(async () => {
  context = await createTestContext();
  cookie = await setupAdmin(context.app);
});

afterEach(async () => {
  await context.close();
});

/** Signs the command line or the app in the way they do it: a request, approved in the browser. */
async function signIn(kind: "command-line" | "mobile", client: string): Promise<string> {
  const started = (
    await call<CliLoginStarted>(context.app, "/api/v1/auth/cli/start", {
      method: "POST",
      body: { client, kind },
    })
  ).body;
  await call(context.app, `/api/v1/auth/cli/requests/${started.userCode}/approve`, {
    method: "POST",
    body: { currentPassword: TEST_PASSWORD },
    cookie,
    origin: TEST_ORIGIN,
  });
  const collected = await call<CliLoginSession>(context.app, "/api/v1/auth/cli/token", {
    method: "POST",
    body: { deviceCode: started.deviceCode },
  });
  return collected.body.token;
}

const withToken = (token: string) => ({ headers: { authorization: `Session ${token}` } });
const list = (credentials: { cookie: string } | { headers: Record<string, string> }) =>
  call<AccountSessionList>(context.app, "/api/v1/me/sessions", credentials);
const end = (
  id: string,
  credentials: { cookie: string; origin?: string } = { cookie, origin: TEST_ORIGIN },
) => call(context.app, `/api/v1/me/sessions/${id}`, { method: "DELETE", ...credentials });

describe("where an account is signed in", () => {
  it("lists the browser, the command line and the phone, the one asking marked, no secret given", async () => {
    await signIn("command-line", "build-box");
    context.advance(60_000);
    const phone = await signIn("mobile", "Ada's phone");

    const { status, body } = await list(withToken(phone));
    expect(status).toBe(200);
    // The browser was used to approve the phone, a minute after the command line signed in.
    expect(body.sessions.map((session) => [session.kind, session.client, session.current])).toEqual([
      ["mobile", "Ada's phone", true],
      ["browser", null, false],
      ["command-line", "build-box", false],
    ]);
    expect(JSON.stringify(body)).not.toContain(phone);
    expect(body.sessions.every((session) => session.userAgent === null || session.kind === "browser")).toBe(
      true,
    );
  });

  it("notes when each session was last used, to the minute", async () => {
    const box = await signIn("command-line", "build-box");
    const signedInAt = context.deps.now();

    context.advance(30_000);
    await list(withToken(box));
    const early = (await list({ cookie })).body.sessions.find((session) => session.kind === "command-line");
    expect(early?.lastUsedAt).toBe(new Date(signedInAt).toISOString());

    context.advance(5 * 60_000);
    await list(withToken(box));
    const later = (await list({ cookie })).body.sessions.find((session) => session.kind === "command-line");
    expect(later?.lastUsedAt).toBe(new Date(context.deps.now()).toISOString());
  });

  it("signs a lost phone out at once", async () => {
    const phone = await signIn("mobile", "Ada's phone");
    const listed = (await list({ cookie })).body.sessions.find((session) => session.kind === "mobile");

    expect((await end(listed?.id as string)).status).toBe(200);
    const after = await list(withToken(phone));
    expect(after.status).toBe(401);
    expect(apiErrorOf(after).code).toBe("invalid_session");
    expect((await list({ cookie })).body.sessions.map((session) => session.kind)).toEqual(["browser"]);
  });

  it("does not end the session making the request: signing out does that", async () => {
    const mine = (await list({ cookie })).body.sessions[0];
    const refused = await end(mine?.id as string);
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused).code).toBe("current_session");
    expect((await list({ cookie })).status).toBe(200);
  });

  it("cannot see or end another account's sessions", async () => {
    const member = await signInMember(context.app, cookie, "bob@example.com", []);
    const theirs = (await list({ cookie: member })).body.sessions[0];
    expect((await list({ cookie })).body.sessions.map((session) => session.id)).not.toContain(theirs?.id);

    expect((await end(theirs?.id as string)).status).toBe(404);
    expect((await list({ cookie: member })).status).toBe(200);
    expect((await end("no-such-session")).status).toBe(404);
  });

  it("is closed to API keys", async () => {
    const created = await call<CreatedApiKey>(context.app, "/api/v1/me/api-keys", {
      method: "POST",
      cookie,
      origin: TEST_ORIGIN,
      body: { name: "ci", level: "write" },
    });
    const bearer = { headers: { authorization: `Bearer ${created.body.token}` } };
    expect((await list(bearer)).status).toBe(403);
  });
});
