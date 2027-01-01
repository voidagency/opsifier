import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ActionDetail,
  ActionPage,
  AllowlistState,
  Approval,
  ApprovalList,
  CliLoginSession,
  CliLoginStarted,
  CreatedApiKey,
  PanelUser,
} from "@opsifier/contract";
import { APPROVAL_HOURS, MAX_WAITING_APPROVALS } from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { approvals, sessions, users } from "../../core/db/schema";
import {
  apiErrorOf,
  authPost,
  call,
  createTestContext,
  listenOnLoopback,
  setupAdmin,
  splitCredentials,
  TEST_ORIGIN,
  TEST_PASSWORD,
  type TestContext,
} from "../../testing/harness";
import * as notifications from "../notifications/service";
import { savePanelDomain } from "../server/settings";
import * as repo from "./repo";

const ALLOWLIST = "/api/v1/server-purpose/allowlist";
const APPROVALS = "/api/v1/approvals";
const FILES = { project: "shop", service: "web", kind: "path", value: "/files/*" };

let context: TestContext;
let admin: string;
let key: string;

const send = <T = unknown>(method: string, path: string, body?: unknown, cookie = admin) =>
  call<T>(context.app, path, { method, body, cookie, origin: TEST_ORIGIN });
const withKey = <T = unknown>(method: string, path: string, body?: unknown, token = key) =>
  call<T>(context.app, path, { method, body, headers: { authorization: `Bearer ${token}` } });

const newKey = async (body: object, cookie = admin) =>
  (
    await send<CreatedApiKey>(
      "POST",
      "/api/v1/me/api-keys",
      { name: "robot", level: "write", ...body },
      cookie,
    )
  ).body;
const open = (value = FILES.value) => ({ method: "POST", path: ALLOWLIST, body: { ...FILES, value } });
const ask = (calls: unknown[] = [open()], token = key, reason = "The pictures of the shop don't show") =>
  withKey<Approval>("POST", APPROVALS, { reason, calls }, token);
/** As the page does: what is approved is what was just read. */
const approve = async (id: string, cookie = admin) => {
  const { body } = await send<Approval>("GET", `${APPROVALS}/${id}`, undefined, cookie);
  return send<Approval>("POST", `${APPROVALS}/${id}/approve`, { revision: body.revision ?? "none" }, cookie);
};
const opened = async () =>
  (await send<AllowlistState>("GET", ALLOWLIST)).body.entries.map(({ value }) => value);

async function newAccount(email: string, role: "member" | "admin") {
  const { body } = await send<PanelUser>("POST", "/api/v1/users", {
    email,
    password: TEST_PASSWORD,
    role,
    projects: role === "member" ? [{ project: "shop", role: "maintainer" }] : [],
  });
  const login = await authPost(context.app, "login", { email, password: TEST_PASSWORD });
  return { id: body.id, cookie: login.cookie as string };
}

beforeEach(async () => {
  context = await createTestContext();
  admin = await setupAdmin(context.app);
  await send("POST", "/api/v1/projects", { name: "shop" });
  await send("POST", "/api/v1/projects/shop/services", { name: "web" });
  await send("POST", "/api/v1/projects/shop/services/web/domains", { host: "shop.example.test", port: 80 });
  await send("PUT", "/api/v1/server-purpose", { purpose: "staging" });
  key = (await newKey({})).token;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await context.close();
});

describe("asking a person for what a key can't do", () => {
  it("refuses the key itself, and says that a person can be asked", async () => {
    const refused = await withKey("POST", ALLOWLIST, FILES);
    expect(refused.status).toBe(403);
    expect(apiErrorOf(refused)).toMatchObject({ code: "session_required", params: { askable: "yes" } });

    const never = await withKey("POST", "/api/v1/users", { email: "a@example.com" });
    expect(apiErrorOf(never).code).toBe("session_required");
    expect(apiErrorOf(never).params).toBeUndefined();
  });

  it("says in plain words what a call would change, and changes nothing", async () => {
    const { status, body } = await ask();

    expect(status).toBe(201);
    expect(body).toMatchObject({
      status: "waiting",
      reason: "The pictures of the shop don't show",
      askedBy: "admin@example.com",
      apiKey: "robot",
      answeredBy: null,
      page: `/approvals/${body.id}`,
      // The key that asks never answers.
      canAnswer: false,
    });
    expect(body.calls).toEqual([
      {
        method: "POST",
        path: ALLOWLIST,
        body: FILES,
        what: {
          action: "exemption_path",
          title: "Open /files/* on shop/web without the server's password",
          server: null,
          project: "shop",
          service: "web",
          values: { value: "/files/*" },
          addresses: expect.arrayContaining(["shop.example.test"]),
        },
        outcome: null,
      },
    ]);
    expect(await opened()).toEqual([]);
  });

  it("makes the call once somebody approves, as them, and gives the key its answer", async () => {
    const { body: asked } = await ask();
    expect((await send<Approval>("GET", `${APPROVALS}/${asked.id}`)).body.canAnswer).toBe(true);

    const done = await approve(asked.id);

    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({
      status: "done",
      answeredBy: "admin@example.com",
      canAnswer: false,
    });
    expect(await opened()).toEqual(["/files/*"]);
    const { body: seen } = await withKey<Approval>("GET", `${APPROVALS}/${asked.id}`);
    expect(seen.calls[0]?.outcome).toMatchObject({
      status: 201,
      answer: { ...FILES, id: expect.any(String) },
    });

    const { items } = (await send<ActionPage>("GET", "/api/v1/actions?type=server.allowlist")).body;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      origin: "session",
      actorEmail: "admin@example.com",
      originDetail: "asked by the API key robot",
    });
  });

  it("makes it only once, however many approve it", async () => {
    const other = await newAccount("other@example.com", "admin");
    const { body: asked } = await ask();

    const both = await Promise.all([approve(asked.id), approve(asked.id, other.cookie)]);

    expect(both.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(apiErrorOf(await approve(asked.id)).code).toBe("approval_not_waiting");
    expect(await opened()).toEqual(["/files/*"]);
    expect((await send<ActionPage>("GET", "/api/v1/actions?type=server.allowlist")).body.items).toHaveLength(
      1,
    );
  });

  it("closes again what is open, which a key can now see", async () => {
    await send("POST", ALLOWLIST, FILES);
    await send("POST", ALLOWLIST, { ...FILES, kind: "method", value: "OPTIONS", path: "/api/*" });
    const { status, body: list } = await withKey<AllowlistState>("GET", ALLOWLIST);
    expect(status).toBe(200);
    const id = list.entries.find(({ kind }) => kind === "method")?.id;

    const { body: asked } = await ask([{ method: "DELETE", path: `${ALLOWLIST}/${id}` }]);
    expect(asked.calls[0]?.what).toMatchObject({
      action: "exemption_removed",
      title: "Ask for the server's password again at OPTIONS /api/* on shop/web",
      values: { value: "OPTIONS /api/*" },
    });

    expect((await approve(asked.id)).body.status).toBe("done");
    expect(await opened()).toEqual(["/files/*"]);
  });

  it("restarts the proxy without the word a person types there", async () => {
    const { body: asked } = await ask([{ method: "POST", path: "/api/v1/server/proxy/restart" }]);
    expect(asked.calls[0]?.what.title).toBe("Restart the proxy of the panel's server");

    const { body: done } = await approve(asked.id);

    expect(done.calls[0]?.outcome).toMatchObject({ status: 202, answer: { type: "proxy.restart" } });
    const action = done.calls[0]?.outcome?.answer as ActionDetail | undefined;
    expect((await send<ActionDetail>("GET", `/api/v1/actions/${action?.id}`)).body).toMatchObject({
      actorEmail: "admin@example.com",
      originDetail: "asked by the API key robot",
    });
  });

  it("stops at the first call that fails, and says what became of each", async () => {
    await send("POST", "/api/v1/projects/shop/services", { name: "api" });
    const onApi = { ...open("/b/*"), body: { ...FILES, service: "api", value: "/b/*" } };
    const { body: asked } = await ask([open("/a/*"), onApi, open("/c/*")]);
    // The second one's service goes away meanwhile.
    await send("DELETE", "/api/v1/projects/shop/services/api", { confirm: "api" });
    await vi.waitFor(async () =>
      expect((await send("GET", "/api/v1/projects/shop/services/api")).status).toBe(404),
    );

    const { body: done } = await approve(asked.id);

    expect(done.status).toBe("failed");
    expect(done.calls.map(({ outcome }) => outcome?.status ?? null)).toEqual([201, 404, null]);
    expect(done.calls[1]?.outcome?.answer).toMatchObject({ error: { code: "not_found" } });
    expect(await opened()).toEqual(["/a/*"]);
  });

  it("takes what somebody has done in the meantime for done, and goes on", async () => {
    const add = (await ask([open("/files/*"), open("/media/*")])).body;
    await send("POST", ALLOWLIST, FILES);

    const added = (await approve(add.id)).body;

    expect(added.status).toBe("done");
    expect(added.calls.map(({ outcome }) => outcome?.status)).toEqual([204, 201]);
    expect(await opened()).toEqual(["/files/*", "/media/*"]);

    const { entries } = (await send<AllowlistState>("GET", ALLOWLIST)).body;
    const closings = entries.map(({ id }) => ({ method: "DELETE", path: `${ALLOWLIST}/${id}` }));
    const remove = (await ask(closings)).body;
    await send("DELETE", closings[0]?.path ?? "");
    expect((await approve(remove.id)).body.status).toBe("done");
    expect(await opened()).toEqual([]);
  });

  it("never takes for closed what somebody closed and opened again", async () => {
    const id = async () => (await send<AllowlistState>("GET", ALLOWLIST)).body.entries[0]?.id;
    await send("POST", ALLOWLIST, FILES);
    const path = `${ALLOWLIST}/${await id()}`;
    const { body: asked } = await ask([{ method: "DELETE", path }]);
    await send("DELETE", path);
    await send("POST", ALLOWLIST, FILES);
    expect(await id()).toBeDefined();

    const { body: failed } = await approve(asked.id);

    expect(failed.status).toBe("failed");
    expect(failed.calls[0]?.outcome).toMatchObject({
      status: 409,
      answer: { error: { code: "approval_outdated" } },
    });
    expect(await opened()).toEqual(["/files/*"]);
    // Asked for again, it is the one that is open now.
    const { body: again } = await ask([{ method: "DELETE", path: `${ALLOWLIST}/${await id()}` }]);
    expect((await approve(again.id)).body.status).toBe("done");
    expect(await opened()).toEqual([]);
  });

  it("does nothing once it is refused, and passes on what the person said", async () => {
    const { body: asked } = await ask();

    const refused = await send<Approval>("POST", `${APPROVALS}/${asked.id}/refuse`, {
      comment: "Open /files/public/* instead",
    });

    expect(refused.body).toMatchObject({ status: "refused", answeredBy: "admin@example.com" });
    expect((await withKey<Approval>("GET", `${APPROVALS}/${asked.id}`)).body.comment).toBe(
      "Open /files/public/* instead",
    );
    expect(apiErrorOf(await approve(asked.id)).code).toBe("approval_not_waiting");
    expect(await opened()).toEqual([]);
  });

  it("can be refused without a word", async () => {
    const { body: asked } = await ask();
    expect((await send<Approval>("POST", `${APPROVALS}/${asked.id}/refuse`)).body).toMatchObject({
      status: "refused",
      comment: null,
    });
  });

  it("goes over the network the same way", async () => {
    const server = await listenOnLoopback(context.app);
    try {
      const { cookie, binding } = splitCredentials(admin);
      const post = async (path: string, headers: Record<string, string>, body?: unknown) =>
        (await fetch(`${server.url}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }).then((response) => response.json())) as Approval;

      const asked = await post(
        APPROVALS,
        { authorization: `Bearer ${key}` },
        { reason: "why", calls: [open()] },
      );
      expect(asked).toMatchObject({ status: "waiting", address: "127.0.0.1" });
      const done = await post(
        `${APPROVALS}/${asked.id}/approve`,
        { cookie, origin: server.url, "x-opsifier-binding": binding ?? "" },
        { revision: asked.revision },
      );

      expect(done.status).toBe("done");
      expect(await opened()).toEqual(["/files/*"]);
    } finally {
      await server.close();
    }
  });
});

describe("what was read when it is approved", () => {
  const addressesOf = (asked: Approval) => asked.calls.flatMap(({ what }) => what.addresses);
  const rename = (service: string, name: string) =>
    send("POST", `/api/v1/projects/shop/services/${service}/rename`, { projectName: "shop", name });
  /** Does something else once the first call of a request is made, before the next one. */
  const afterFirstCall = (meanwhile: () => void) => {
    const save = repo.saveProgress;
    vi.spyOn(repo, "saveProgress").mockImplementationOnce((...progress) => {
      save(...progress);
      meanwhile();
    });
  };

  beforeEach(async () => {
    await send("POST", "/api/v1/projects/shop/services", { name: "back" });
    await send("POST", "/api/v1/projects/shop/services/back/domains", {
      host: "back.example.test",
      port: 80,
    });
  });

  it("is the site that opens, whatever its name was given to meanwhile", async () => {
    const { body: asked } = await ask();
    expect(addressesOf(asked)).toContain("shop.example.test");
    expect((await rename("web", "old")).status).toBe(200);
    expect((await rename("back", "web")).status).toBe(200);

    const changed = await approve(asked.id);

    expect(changed.status).toBe(409);
    expect(apiErrorOf(changed).code).toBe("approval_changed");
    expect(await opened()).toEqual([]);
    // It goes on waiting, with what it says now: whoever read it before has not read that.
    const { body: now } = await send<Approval>("GET", `${APPROVALS}/${asked.id}`);
    expect(now).toMatchObject({ status: "waiting", canAnswer: true });
    expect(addressesOf(now)).toContain("back.example.test");
    expect(addressesOf(now)).not.toContain("shop.example.test");
    const stale = await send("POST", `${APPROVALS}/${asked.id}/approve`, { revision: asked.revision });
    expect(apiErrorOf(stale).code).toBe("approval_changed");
    expect(await opened()).toEqual([]);

    expect((await approve(asked.id)).body.status).toBe("done");
    expect(await opened()).toEqual(["/files/*"]);
  });

  it("tells a wildcard from the name it is under, and has it read when it comes meanwhile", async () => {
    const { body: asked } = await ask();
    expect(addressesOf(asked)).not.toContain("*.shop.example.test");
    const added = await send("POST", "/api/v1/projects/shop/services/web/domains", {
      host: "shop.example.test",
      port: 80,
      https: false,
      wildcard: true,
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);

    const stale = await send("POST", `${APPROVALS}/${asked.id}/approve`, { revision: asked.revision });

    expect(apiErrorOf(stale).code).toBe("approval_changed");
    expect(await opened()).toEqual([]);
    const { body: now } = await send<Approval>("GET", `${APPROVALS}/${asked.id}`);
    expect(addressesOf(now)).toEqual(expect.arrayContaining(["*.shop.example.test", "shop.example.test"]));
    expect((await approve(asked.id)).body.status).toBe("done");
  });

  it("has to be named by whoever approves it", async () => {
    const { body: asked } = await ask();
    expect((await send("POST", `${APPROVALS}/${asked.id}/approve`)).status).toBe(400);
    expect((await send("POST", `${APPROVALS}/${asked.id}/approve`, { revision: "" })).status).toBe(400);
    expect(await opened()).toEqual([]);
  });

  it("holds for each of its calls when its turn comes", async () => {
    const { body: asked } = await ask([
      open(),
      { ...open(), body: { ...FILES, service: "back" } },
      open("/c/*"),
    ]);
    const file = join(context.deps.config.traefikDynamicDir, "shop__back.yaml");
    afterFirstCall(() =>
      writeFileSync(file, readFileSync(file, "utf8").replaceAll("back.example.test", "else.example.test")),
    );

    const { body: done } = await approve(asked.id);

    expect(done.status).toBe("failed");
    expect(done.calls.map(({ outcome }) => outcome?.status ?? null)).toEqual([201, 409, null]);
    expect(done.calls[1]?.outcome?.answer).toMatchObject({ error: { code: "approval_outdated" } });
    expect(await opened()).toEqual(["/files/*"]);
  });

  it("is made with the rights the person still has when its turn comes", async () => {
    const other = await newAccount("other@example.com", "admin");
    const { body: asked } = await ask([open("/a/*"), open("/b/*")]);
    afterFirstCall(() =>
      context.deps.db.update(users).set({ role: "member" }).where(eq(users.id, other.id)).run(),
    );

    await approve(asked.id, other.cookie);

    const { body: done } = await send<Approval>("GET", `${APPROVALS}/${asked.id}`);
    expect(done.status).toBe("failed");
    expect(done.calls.map(({ outcome }) => outcome?.status ?? null)).toEqual([201, 403]);
    expect(await opened()).toEqual(["/a/*"]);
  });

  it("stops with the session it was approved from", async () => {
    const { body: asked } = await ask([open("/a/*"), open("/b/*")]);
    afterFirstCall(() => context.deps.db.delete(sessions).run());

    await approve(asked.id);

    const { body: done } = await withKey<Approval>("GET", `${APPROVALS}/${asked.id}`);
    expect(done.status).toBe("failed");
    expect(done.calls.map(({ outcome }) => outcome?.status ?? null)).toEqual([201, 403]);
  });

  it("shows every site it is about, however many the server has", async () => {
    const domains = Array.from(
      { length: 700 },
      (_, index) => `site-${index}.a-rather-long-name.example.test`,
    );
    const rule = domains.map((host) => `Host(\`${host}\`)`);
    const file = join(context.deps.config.traefikDynamicDir, "shop__web.yaml");
    const routes = rule.map(
      (one, index) =>
        `    many-${index}: { rule: "${one} && PathPrefix(\`/\`)", service: shop_web-0, entryPoints: [web], middlewares: [opsifier-protect-noindex] }`,
    );
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace("  routers:\n", `  routers:\n${routes.join("\n")}\n`),
    );
    expect(JSON.stringify((await send("GET", "/api/v1/server-purpose")).body).length).toBeGreaterThan(65536);

    const { status, body: asked } = await ask();

    expect(status, JSON.stringify(asked)).toBe(201);
    expect(addressesOf(asked)).toEqual(expect.arrayContaining(domains));
    expect(addressesOf(asked)).toEqual([...addressesOf(asked)].sort());
    expect((await approve(asked.id)).body.status).toBe("done");
  });
});

describe("what can't be asked for", () => {
  it.each([
    ["POST", "/api/v1/users"],
    ["PUT", "/api/v1/users/some-id"],
    ["POST", "/api/v1/users/invitations"],
    ["POST", "/api/v1/me/api-keys"],
    ["PUT", "/api/v1/settings/two-factor"],
    ["PUT", "/api/v1/server-purpose"],
    ["POST", "/api/v1/server-purpose/users"],
    ["PUT", "/api/v1/nodes/front/server-purpose"],
    ["POST", "/api/v1/nodes/front/server-purpose/users"],
    ["POST", "/api/v1/nodes"],
    ["DELETE", "/api/v1/nodes/front"],
    ["POST", "/api/v1/dns/accounts"],
    ["POST", "/api/v1/certificates"],
    ["POST", "/api/v1/server/proxy/dashboard"],
    ["POST", "/api/v1/server/proxy/environment/reveal"],
    ["POST", "/api/v1/server/reboot"],
    ["POST", "/api/v1/server/backup/key"],
    ["POST", "/api/v1/system/update"],
    ["PUT", "/api/v1/projects/shop/members/some-id"],
    ["POST", "/api/v1/projects/shop/services/web/deployments/trigger/rotate"],
    ["POST", "/api/v1/projects/shop/services/web/registry/accesses"],
    ["DELETE", "/api/v1/projects/shop"],
    ["POST", "/api/v1/approvals"],
    ["POST", "/api/v1/approvals/some-id/approve"],
    ["POST", "/api/v1/nodes/front/nodes/back/server-purpose/allowlist"],
    ["PUT", "/api/v1/server-purpose/allowlist"],
    ["DELETE", "/api/v1/server-purpose/allowlist"],
    ["POST", "/api/v1/server-purpose/allowlist/some-id"],
  ])("refuses %s %s", async (method, path) => {
    const result = await ask([{ method, path, body: FILES }]);

    expect(result.status).toBe(400);
    expect(apiErrorOf(result).code).toBe("not_askable");
  });

  it.each([
    "/api/v1/server-purpose/allowlist/",
    "/api/v1//server-purpose/allowlist",
    "/api/v1/projects/../server-purpose/allowlist",
    "/api/v1/./server-purpose/allowlist",
    "/api/v1/server-purpose%2fallowlist",
    "/api/v1/server-purpose/allowlist?x=1",
    "/api/v1/server-purpose/allowlist#x",
    "//evil.example/api/v1/server-purpose/allowlist",
    "https://evil.example/api/v1/server-purpose/allowlist",
    "server-purpose/allowlist",
    "",
  ])("takes %j for no path of a call", async (path) => {
    const result = await ask([{ method: "POST", path, body: FILES }]);

    expect(result.status).toBe(400);
    expect(apiErrorOf(result).code).toBe("validation_failed");
  });

  it("refuses at once what the call itself would refuse", async () => {
    const wrong = await ask([open(), open("/*")]);
    expect(wrong.status).toBe(400);
    expect(Object.keys(apiErrorOf(wrong).fields ?? {})).toEqual(["calls.1.body.value"]);

    const unknown = await ask([{ ...open(), body: { ...FILES, service: "nothing" } }]);
    expect(unknown.status).toBe(404);

    const gone = await ask([{ method: "DELETE", path: `${ALLOWLIST}/nothing` }]);
    expect(gone.status).toBe(404);

    const nowhere = await ask([{ method: "POST", path: "/api/v1/nodes/nowhere/server/proxy/restart" }]);
    expect(nowhere.status).toBe(404);

    await send("POST", ALLOWLIST, FILES);
    expect(apiErrorOf(await ask()).code).toBe("allowlist_entry_exists");
    expect((await send<ApprovalList>("GET", APPROVALS)).body.approvals).toEqual([]);
  });

  it("never reaches further than the account behind the key, nor than the key", async () => {
    const reading = (await newKey({ name: "reader", level: "read" })).token;
    expect(apiErrorOf(await ask([open()], reading)).code).toBe("read_only_key");

    const narrowed = (await newKey({ name: "narrow", projects: ["shop"] })).token;
    expect(apiErrorOf(await ask([open()], narrowed)).code).toBe("admin_required");

    const member = await newAccount("sam@example.com", "member");
    const theirs = (await newKey({ name: "sam" }, member.cookie)).token;
    expect(apiErrorOf(await ask([open()], theirs)).code).toBe("admin_required");
    expect(apiErrorOf(await withKey("GET", ALLOWLIST, undefined, theirs)).code).toBe("admin_required");
  });

  it("wants a reason, and shows it without what could hide something", async () => {
    expect((await ask([open()], key, "  ")).status).toBe(400);
    expect((await ask([open()], key, "x".repeat(501))).status).toBe(400);
    const { body } = await ask([open()], key, "The\u202E pictures\u0007\nof the shop");
    expect(body.reason).toBe("The pictures\nof the shop");
  });
});

describe("who answers", () => {
  /** What a person signs in from their browser: the command line, or the phone app. */
  const signIn = async (client: { client: string; kind?: "mobile" }) => {
    const { body: started } = await call<CliLoginStarted>(context.app, "/api/v1/auth/cli/start", {
      method: "POST",
      body: client,
    });
    await send("POST", `/api/v1/auth/cli/requests/${started.userCode}/approve`, {
      currentPassword: TEST_PASSWORD,
    });
    const { body: session } = await call<CliLoginSession>(context.app, "/api/v1/auth/cli/token", {
      method: "POST",
      body: { deviceCode: started.deviceCode },
    });
    return <T>(method: string, path: string, body?: unknown) =>
      call<T>(context.app, path, { method, body, headers: { authorization: `Session ${session.token}` } });
  };

  it("takes one from the phone app, which a person holds", async () => {
    const { body: asked } = await ask();
    const { body: another } = await ask([open("/pictures/*")]);
    const onPhone = await signIn({ client: "phone", kind: "mobile" });

    const list = await onPhone<ApprovalList>("GET", `${APPROVALS}?waiting=true`);
    expect(list.body.waiting).toBe(2);
    expect(list.body.approvals.every(({ canAnswer }) => canAnswer)).toBe(true);
    const done = await onPhone<Approval>("POST", `${APPROVALS}/${asked.id}/approve`, {
      revision: asked.revision,
    });
    expect(done.body).toMatchObject({ status: "done", answeredBy: "admin@example.com", canAnswer: false });
    expect(await opened()).toEqual([FILES.value]);
    const refused = await onPhone<Approval>("POST", `${APPROVALS}/${another.id}/refuse`, {
      comment: "Not these",
    });
    expect(refused.body).toMatchObject({ status: "refused", comment: "Not these" });
    expect(await opened()).toEqual([FILES.value]);
  });

  it("takes no answer from a program: neither a key nor a session of the command line", async () => {
    const { body: asked } = await ask();
    const read = { revision: asked.revision };
    expect(apiErrorOf(await withKey("POST", `${APPROVALS}/${asked.id}/approve`, read)).code).toBe(
      "session_required",
    );
    const asSession = await signIn({ client: "laptop" });

    expect((await asSession<Approval>("GET", `${APPROVALS}/${asked.id}`)).body.canAnswer).toBe(false);
    for (const [verb, body] of [["approve", read], ["refuse"]] as const) {
      const result = await asSession("POST", `${APPROVALS}/${asked.id}/${verb}`, body);
      expect(result.status).toBe(403);
      expect(apiErrorOf(result).code).toBe("browser_required");
    }
    expect(await opened()).toEqual([]);
    expect((await approve(asked.id)).body.status).toBe("done");
  });

  it("is anyone who could do it themselves, and nobody else hears of it", async () => {
    const other = await newAccount("other@example.com", "admin");
    const member = await newAccount("sam@example.com", "member");
    const { body: asked } = await ask();

    expect((await send("GET", `${APPROVALS}/${asked.id}`, undefined, member.cookie)).status).toBe(404);
    expect((await approve(asked.id, member.cookie)).status).toBe(404);
    expect((await send<ApprovalList>("GET", APPROVALS, undefined, member.cookie)).body).toEqual({
      approvals: [],
      waiting: 0,
    });
    expect((await call(context.app, `${APPROVALS}/${asked.id}`)).status).toBe(401);
    const stranger = (await newKey({ name: "another" })).token;
    expect((await withKey("GET", `${APPROVALS}/${asked.id}`, undefined, stranger)).status).toBe(404);

    const list = await send<ApprovalList>("GET", `${APPROVALS}?waiting=true`, undefined, other.cookie);
    expect(list.body.waiting).toBe(1);
    expect((await approve(asked.id, other.cookie)).body.answeredBy).toBe("other@example.com");
    expect(
      (await send<ApprovalList>("GET", `${APPROVALS}?waiting=true`, undefined, other.cookie)).body,
    ).toEqual({ approvals: [], waiting: 0 });
    expect((await send<ApprovalList>("GET", APPROVALS)).body.approvals).toHaveLength(1);
  });

  it("has a day for it", async () => {
    const { body: asked } = await ask();
    context.advance(APPROVAL_HOURS * 60 * 60 * 1000 + 1);
    admin = (await authPost(context.app, "login", { email: "admin@example.com", password: TEST_PASSWORD }))
      .cookie as string;

    const late = await approve(asked.id);

    expect(late.status).toBe(409);
    expect(apiErrorOf(late)).toMatchObject({ code: "approval_not_waiting", params: { status: "expired" } });
    expect((await withKey<Approval>("GET", `${APPROVALS}/${asked.id}`)).body.status).toBe("expired");
    expect(await opened()).toEqual([]);
  });

  it("can't bring back to life the request of a key that was revoked", async () => {
    const stolen = await newKey({ name: "stolen" });
    const { body: asked } = await ask([open()], stolen.token);
    await send("DELETE", `/api/v1/me/api-keys/${stolen.id}`);

    const result = await approve(asked.id);

    expect(apiErrorOf(result)).toMatchObject({
      code: "approval_not_waiting",
      params: { status: "withdrawn" },
    });
    expect(await opened()).toEqual([]);
  });

  it("nor the one of an account that lost its rights", async () => {
    const other = await newAccount("other@example.com", "admin");
    const theirs = (await newKey({ name: "other" }, other.cookie)).token;
    const { body: asked } = await ask([open()], theirs);
    await send("POST", `/api/v1/users/${other.id}/active`, { active: false });

    expect(apiErrorOf(await approve(asked.id)).params).toEqual({ status: "withdrawn" });
    expect(await opened()).toEqual([]);
  });

  it("finds a request gone once whoever asked took it back", async () => {
    const { body: asked } = await ask();
    const stranger = (await newKey({ name: "another" })).token;
    expect((await withKey("DELETE", `${APPROVALS}/${asked.id}`, undefined, stranger)).status).toBe(404);
    const other = await newAccount("other@example.com", "admin");
    expect((await send("DELETE", `${APPROVALS}/${asked.id}`, undefined, other.cookie)).status).toBe(403);

    expect((await withKey<Approval>("DELETE", `${APPROVALS}/${asked.id}`)).body.status).toBe("withdrawn");

    expect(apiErrorOf(await approve(asked.id)).params).toEqual({ status: "withdrawn" });
    expect((await withKey("DELETE", `${APPROVALS}/${asked.id}`)).status).toBe(409);
  });
});

describe("how much is asked", () => {
  it("gives the same request back while it waits, and calls people once", async () => {
    const told = vi.spyOn(notifications, "emitEvent");
    // Where people sign in, which is not the address the panel gave itself.
    await savePanelDomain(context.deps, { customDomain: "panel.example.com", serveOnIp: true }, undefined);
    const { body: asked } = await ask();
    const again = await ask([open()], key, "Asked again after a while");

    expect(again.status).toBe(200);
    expect(again.body.id).toBe(asked.id);
    await vi.waitFor(() => expect(told).toHaveBeenCalled());
    expect(told).toHaveBeenCalledTimes(1);
    expect(told.mock.calls[0]?.[1]).toMatchObject({
      id: `approval:${asked.id}`,
      name: "approvalAsked",
      title:
        "The API key robot asks for an approval: Open /files/* on shop/web without the server's password",
      body: expect.stringContaining(` https://panel.example.com/approvals/${asked.id}`),
    });
    // The reason is read on the page: a program could put a link to a false panel in it.
    expect(told.mock.calls[0]?.[1].body).not.toContain("pictures");

    await approve(asked.id);
    await send(
      "DELETE",
      `${ALLOWLIST}/${(await send<AllowlistState>("GET", ALLOWLIST)).body.entries[0]?.id}`,
    );
    expect((await ask()).status).toBe(201);
  });

  it("calls nobody again after a no, and says so to whoever reads it next", async () => {
    const told = vi.spyOn(notifications, "emitEvent");
    const { body: first } = await ask();
    expect(first.refusedBefore).toBeNull();
    await vi.waitFor(() => expect(told).toHaveBeenCalledTimes(1));
    await send("POST", `${APPROVALS}/${first.id}/refuse`, { comment: "Not this folder" });

    const { status, body: again } = await ask();

    expect(status).toBe(201);
    expect(again.refusedBefore).toEqual({
      by: "admin@example.com",
      at: expect.any(String),
      comment: "Not this folder",
    });
    // Nor when it is taken back and asked for once more. Something else is another matter.
    await withKey("DELETE", `${APPROVALS}/${again.id}`);
    expect((await ask()).body.refusedBefore).toMatchObject({ comment: "Not this folder" });
    expect((await ask([open("/other/*")])).body.refusedBefore).toBeNull();
    await vi.waitFor(() => expect(told).toHaveBeenCalledTimes(2));
    expect(told.mock.calls[1]?.[1].title).toContain("/other/*");

    context.advance(APPROVAL_HOURS * 60 * 60 * 1000 + 1);
    expect((await ask()).status).toBe(201);
    await vi.waitFor(() => expect(told).toHaveBeenCalledTimes(3));
  });

  it("calls people only so often for one account, whatever it asks for", async () => {
    const told = vi.spyOn(notifications, "emitEvent");
    for (let index = 0; index < 14; index += 1) {
      const { status, body } = await ask([open(`/files-${index}/*`)]);
      expect(status).toBe(201);
      await withKey("DELETE", `${APPROVALS}/${body.id}`);
    }
    await vi.waitFor(() => expect(told).toHaveBeenCalledTimes(10));
  });

  it("keeps the newest, and all that still wait", async () => {
    const { body: waiting } = await ask();
    const row = context.deps.db.select().from(approvals).get();
    const at = (ago: number) => new Date(context.deps.now() - ago * 1000);
    if (row !== undefined) {
      const old = Array.from({ length: 600 }, (_, index) => ({
        ...row,
        id: `old-${index}`,
        status: "refused" as const,
        askedAt: at(index + 1),
        answeredAt: at(index + 1),
      }));
      context.deps.db.insert(approvals).values(old).run();
      context.deps.db
        .update(approvals)
        .set({ askedAt: at(1000) })
        .where(eq(approvals.id, waiting.id))
        .run();
    }

    await ask([open("/other/*")]);

    const kept = context.deps.db.select().from(approvals).all();
    expect(kept.map(({ id }) => id)).toContain(waiting.id);
    expect(kept.length).toBeLessThanOrEqual(502);
    expect(kept.map(({ id }) => id)).toContain("old-1");
    expect(kept.map(({ id }) => id)).not.toContain("old-599");
  });

  it("lets so many wait at a time", async () => {
    for (let index = 0; index < MAX_WAITING_APPROVALS; index += 1) {
      expect((await ask([open(`/files-${index}/*`)])).status).toBe(201);
    }

    const tooMany = await ask([open("/one-more/*")]);

    expect(tooMany.status).toBe(409);
    expect(apiErrorOf(tooMany).code).toBe("approvals_full");
  });

  it("lets an account ask so often", async () => {
    let last = 0;
    for (let index = 0; index < 31; index += 1) {
      last = (await ask([open()])).status;
    }
    expect(last).toBe(429);
  });
});

describe("a panel that stops in the middle", () => {
  it("doesn't start again by itself, and says that it can't tell", async () => {
    const { body: asked } = await ask([open("/a/*"), open("/b/*")]);
    context.deps.db.update(approvals).set({ status: "running" }).where(eq(approvals.id, asked.id)).run();

    const next = await context.restart();

    const { body } = await call<Approval>(next.app, `${APPROVALS}/${asked.id}`, { cookie: admin });
    expect(body.status).toBe("failed");
    expect(body.calls.map(({ outcome }) => outcome?.status ?? null)).toEqual([0, null]);
    expect(body.calls[0]?.outcome?.answer).toMatchObject({ error: { code: "approval_interrupted" } });
    expect(await opened()).toEqual([]);
  });
});
