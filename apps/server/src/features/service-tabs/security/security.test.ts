import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ActionPage,
  type BasicAuthEntry,
  type BasicAuthException,
  type BasicAuthExceptionList,
  type BasicAuthList,
  type DomainEntry,
  MAX_BASIC_AUTH_EXCEPTIONS,
  type RevealedSecret,
  type StoredBasicAuthEntry,
} from "@opsifier/contract";
import bcrypt from "bcryptjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { NO_METHOD_OVERRIDE_MIDDLEWARE } from "../../../core/proxy";
import {
  apiErrorOf,
  call,
  createTestContext,
  setupAdmin,
  TEST_ORIGIN,
  type TestContext,
} from "../../../testing/harness";
import { serviceRedactor } from "../../services/masking";
import { findService, saveServiceSpec } from "../../services/repo";
import { BASIC_AUTH_PASSWORD_CONTEXT } from "../../services/spec";

let context: TestContext;
let cookie: string;

const api = <T = unknown>(path: string, method = "GET", body?: unknown) =>
  call<T>(context.app, `/api/v1/projects/shop/services/web${path}`, {
    method,
    body,
    cookie,
    origin: TEST_ORIGIN,
  });

const proxyFile = () =>
  parse(readFileSync(join(context.dataDir, "traefik/dynamic/shop__web.yaml"), "utf8")) as {
    http: {
      routers: Record<string, { middlewares?: string[] }>;
      middlewares?: Record<string, { basicAuth?: { users: string[]; removeHeader: boolean } }>;
    };
  };

beforeEach(async () => {
  context = await createTestContext();
  cookie = await setupAdmin(context.app);
  await call(context.app, "/api/v1/projects", {
    method: "POST",
    body: { name: "shop" },
    cookie,
    origin: TEST_ORIGIN,
  });
  await call(context.app, "/api/v1/projects/shop/services", {
    method: "POST",
    body: { name: "web" },
    cookie,
    origin: TEST_ORIGIN,
  });
});

afterEach(async () => {
  await context.close();
});

const credentials = { username: "probeuser", password: "a long and fake secret" };

const reveal = (id: string) => api<RevealedSecret>(`/basic-auth/${id}/reveal`, "POST");
const storedEntry = () => findService(context.deps.db, "shop", "web")?.spec.basicAuth[0];
const traefikText = () => readFileSync(join(context.dataDir, "traefik/dynamic/shop__web.yaml"), "utf8");

describe("the basic auth tab", () => {
  it("hashes the password for Traefik and attaches the middleware to every router", async () => {
    const created = await api<BasicAuthEntry>("/basic-auth", "POST", credentials);

    expect(created.status).toBe(201);
    expect(created.body).toEqual({ id: expect.any(String), username: "probeuser", revealable: true });

    const { http } = proxyFile();
    const auth = http.middlewares?.["opsifier-auth-shop_web"]?.basicAuth;
    expect(auth?.removeHeader).toBe(true);
    const [user, hash] = (auth?.users[0] ?? "").split(":") as [string, string];
    expect(user).toBe("probeuser");
    expect(hash).toMatch(/^\$2[aby]\$10\$/);
    expect(hash).not.toContain(credentials.password);
    expect(await bcrypt.compare(credentials.password, hash)).toBe(true);
    for (const router of Object.values(http.routers)) {
      expect(router.middlewares).toContain("opsifier-auth-shop_web");
    }
  });

  it("never sends back a password, a hash or the sealed password, except through a reveal", async () => {
    await api("/basic-auth", "POST", credentials);
    const sealed = storedEntry()?.sealedPassword ?? "";

    const list = await api<BasicAuthList>("/basic-auth");
    expect(JSON.stringify(list.body)).not.toMatch(/password|\$2[aby]\$/);
    expect(JSON.stringify(list.body)).not.toContain(sealed);
    expect(list.body.entries[0]).toEqual({ id: expect.any(String), username: "probeuser", revealable: true });

    const detail = JSON.stringify((await api("")).body);
    expect(detail).not.toMatch(/\$2[aby]\$/);
    expect(detail).not.toContain(sealed);
    expect(detail).not.toContain(credentials.password);
  });

  it("keeps the password sealed with the panel's key, and out of Traefik's file", async () => {
    await api("/basic-auth", "POST", credentials);
    const sealed = storedEntry()?.sealedPassword ?? "";

    expect(sealed).toMatch(/^v1\./);
    expect(sealed).not.toContain(credentials.password);
    expect(context.deps.secrets.unseal(sealed, BASIC_AUTH_PASSWORD_CONTEXT)).toBe(credentials.password);
    expect(traefikText()).not.toContain(sealed);
    expect(traefikText()).not.toContain(credentials.password);
  });

  it("shows a kept password, uncached, and the activity log names who asked", async () => {
    const created = await api<BasicAuthEntry>("/basic-auth", "POST", credentials);

    const shown = await reveal(created.body.id);

    expect(shown.status).toBe(200);
    expect(shown.body).toEqual({ value: credentials.password });
    expect(shown.headers.get("cache-control")).toBe("no-store");
    const actions = await call<ActionPage>(context.app, "/api/v1/actions?limit=100", {
      cookie,
      origin: TEST_ORIGIN,
    });
    const reveals = actions.body.items.filter((action) => action.type === "service.security-reveal");
    expect(reveals.map(({ title, actorEmail, status }) => ({ title, actorEmail, status }))).toEqual([
      {
        title: "Reveal the basic auth password of probeuser on shop/web",
        actorEmail: "admin@example.com",
        status: "succeeded",
      },
    ]);
  });

  it("hides a kept password from the service's output, like its other secrets", async () => {
    await api("/basic-auth", "POST", credentials);

    const redact = serviceRedactor(context.deps, { projectName: "shop", serviceName: "web" });

    expect(redact.apply(`login with ${credentials.password} now`)).not.toContain(credentials.password);
  });

  it("keeps the stored hash and password when an edit leaves the password blank", async () => {
    const created = await api<BasicAuthEntry>("/basic-auth", "POST", credentials);
    const before = storedEntry();

    const updated = await api<BasicAuthEntry>(`/basic-auth/${created.body.id}`, "PUT", {
      username: "renamed",
    });

    expect(updated.status).toBe(200);
    expect(updated.body).toEqual({ id: created.body.id, username: "renamed", revealable: true });
    const entry = storedEntry();
    expect(entry?.username).toBe("renamed");
    expect(entry?.passwordHash).toBe(before?.passwordHash);
    expect(entry?.sealedPassword).toBe(before?.sealedPassword);
    expect(await bcrypt.compare(credentials.password, entry?.passwordHash ?? "")).toBe(true);
    expect((await reveal(created.body.id)).body.value).toBe(credentials.password);
  });

  it("re-hashes and keeps the new password when an edit sets one", async () => {
    const created = await api<BasicAuthEntry>("/basic-auth", "POST", credentials);
    await api(`/basic-auth/${created.body.id}`, "PUT", { username: "probeuser", password: "another one" });

    const entry = storedEntry();
    expect(await bcrypt.compare("another one", entry?.passwordHash ?? "")).toBe(true);
    expect(await bcrypt.compare(credentials.password, entry?.passwordHash ?? "")).toBe(false);
    expect((await reveal(created.body.id)).body.value).toBe("another one");
  });

  it("cannot show a password saved as a hash only, until the user gets a new one", async () => {
    const record = findService(context.deps.db, "shop", "web");
    if (record === undefined) {
      throw new Error("The service should exist.");
    }
    // As saved before the panel kept passwords: the stored entry has no sealed password at all.
    const legacy = {
      id: "legacy",
      username: "olduser",
      passwordHash: await bcrypt.hash("forgotten", 4),
    } as unknown as StoredBasicAuthEntry;
    saveServiceSpec(context.deps.db, "shop", "web", { ...record.spec, basicAuth: [legacy] }, new Date());

    expect((await api<BasicAuthList>("/basic-auth")).body.entries).toEqual([
      { id: "legacy", username: "olduser", revealable: false },
    ]);
    const refused = await reveal("legacy");
    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused).code).toBe("password_not_kept");

    await api("/basic-auth/legacy", "PUT", { username: "olduser" });
    expect((await reveal("legacy")).status).toBe(409);

    const renewed = await api<BasicAuthEntry>("/basic-auth/legacy", "PUT", {
      username: "olduser",
      password: "a fresh one",
    });
    expect(renewed.body.revealable).toBe(true);
    expect((await reveal("legacy")).body.value).toBe("a fresh one");
  });

  it("removes the middleware with the last entry", async () => {
    const created = await api<BasicAuthEntry>("/basic-auth", "POST", credentials);
    expect((await api(`/basic-auth/${created.body.id}`, "DELETE")).status).toBe(200);

    expect(proxyFile().http.middlewares ?? {}).toEqual({});
    for (const router of Object.values(proxyFile().http.routers)) {
      expect(router.middlewares).not.toContain("opsifier-auth-shop_web");
    }
    expect((await api<BasicAuthList>("/basic-auth")).body.entries).toEqual([]);
  });

  it("refuses a username that is already listed", async () => {
    await api("/basic-auth", "POST", credentials);
    const result = await api("/basic-auth", "POST", { ...credentials, password: "something else" });

    expect(result.status).toBe(409);
    expect(apiErrorOf(result).code).toBe("basic_auth_taken");
    expect(apiErrorOf(result).fields?.username).toBeTruthy();
  });

  it("answers 404 for an entry that does not exist", async () => {
    expect((await api("/basic-auth/nope", "PUT", { username: "x" })).status).toBe(404);
    expect((await api("/basic-auth/nope", "DELETE")).status).toBe(404);
    expect((await reveal("nope")).status).toBe(404);
  });

  it.each([
    [{}, "username"],
    [{ username: "", password: "x" }, "username"],
    [{ username: "   ", password: "x" }, "username"],
    [{ username: "with space", password: "x" }, "username"],
    [{ username: "co:lon", password: "x" }, "username"],
    [{ username: "new\nline", password: "x" }, "username"],
    [{ username: "u" }, "password"],
    [{ username: "u", password: "" }, "password"],
    [{ username: "u", password: "   " }, "password"],
    [{ username: "u", password: "x".repeat(73) }, "password"],
    [{ username: "u", password: "é".repeat(37) }, "password"],
  ])("rejects %j", async (body, field) => {
    const result = await api("/basic-auth", "POST", body);

    expect(result.status).toBe(400);
    expect(apiErrorOf(result).fields?.[field]).toBeTruthy();
    expect((await api<BasicAuthList>("/basic-auth")).body.entries).toEqual([]);
  });

  it("rejects a blank password on an edit, while an absent one keeps the old", async () => {
    const created = await api<BasicAuthEntry>("/basic-auth", "POST", credentials);
    const result = await api(`/basic-auth/${created.body.id}`, "PUT", { username: "u", password: "" });
    expect(result.status).toBe(400);
  });
});

describe("exceptions to the basic auth", () => {
  const AUTH = "opsifier-auth-shop_web";
  const addException = (body: Record<string, unknown>) =>
    api<BasicAuthException>("/basic-auth-exceptions", "POST", body);
  const listExceptions = async () =>
    (await api<BasicAuthExceptionList>("/basic-auth-exceptions")).body.exceptions;
  const addDomain = async (host: string, service = "web") =>
    (
      await call<DomainEntry>(context.app, `/api/v1/projects/shop/services/${service}/domains`, {
        method: "POST",
        body: { host, https: false },
        cookie,
        origin: TEST_ORIGIN,
      })
    ).body;
  const routers = () => Object.entries(proxyFile().http.routers);
  const twins = () => routers().filter(([name]) => name.startsWith("opsifier-except-"));
  const asking = () =>
    routers()
      .filter(([, router]) => router.middlewares?.includes(AUTH))
      .map(([name]) => name);

  beforeEach(async () => {
    await api("/basic-auth", "POST", credentials);
  });

  it("lets a method through on its path, on every route at once, without the password, and records it", async () => {
    await addDomain("back.example.test");

    const created = await addException({ kind: "method", value: "POST", path: "/webform/*" });

    expect(created.status).toBe(201);
    expect(created.body).toEqual({
      id: expect.any(String),
      kind: "method",
      value: "POST",
      path: "/webform/*",
      domain: null,
    });
    expect(twins().length).toBeGreaterThan(0);
    for (const [, twin] of twins()) {
      expect((twin as { rule: string }).rule).toMatch(
        /\) && \(\(Method\(`POST`\) && \(PathPrefix\(`\/webform\/`\) && !PathRegexp\(`[^`]+`\)\)\)\)$/,
      );
      expect(twin.middlewares ?? []).not.toContain(AUTH);
      expect(twin.middlewares ?? []).toContain(NO_METHOD_OVERRIDE_MIDDLEWARE);
    }
    expect(asking().length).toBeGreaterThan(0);
    const actions = await call<ActionPage>(context.app, "/api/v1/actions?limit=100", {
      cookie,
      origin: TEST_ORIGIN,
    });
    expect(actions.body.items.map(({ type, title }) => ({ type, title }))).toContainEqual({
      type: "service.security",
      title: "Let POST /webform/* through without the basic auth of shop/web",
    });
  });

  it("spares a whole domain, shown by its address, and leaves the others asking", async () => {
    await addDomain("back.example.test");
    const front = await addDomain("front.example.test");

    const created = await addException({ kind: "domain", value: front.id });

    expect(created.body).toMatchObject({ kind: "domain", value: front.id, domain: front.url });
    expect(await listExceptions()).toEqual([created.body]);
    const frontRouters = routers().filter(([, router]) =>
      (router as { rule: string }).rule.includes("front.example.test"),
    );
    expect(frontRouters.length).toBeGreaterThan(0);
    for (const [, router] of frontRouters) {
      expect(router.middlewares ?? []).not.toContain(AUTH);
    }
    expect(asking().some((name) => !frontRouters.some(([front]) => front === name))).toBe(true);
    expect(twins()).toEqual([]);
  });

  it("refuses a domain that is not one of this service's", async () => {
    await call(context.app, "/api/v1/projects/shop/services", {
      method: "POST",
      body: { name: "api" },
      cookie,
      origin: TEST_ORIGIN,
    });
    const other = await addDomain("api.example.test", "api");

    for (const value of [other.id, "missing"]) {
      const result = await addException({ kind: "domain", value });
      expect(result.status).toBe(400);
      expect(apiErrorOf(result).fields?.value).toBeTruthy();
    }
    expect(await listExceptions()).toEqual([]);
  });

  it("forgets a domain's exception with the domain, so a new domain asks for the password", async () => {
    const front = await addDomain("front.example.test");
    await addException({ kind: "domain", value: front.id });
    await addException({ kind: "path", value: "/webform" });

    expect((await api(`/domains/${front.id}`, "DELETE")).status).toBe(200);

    expect((await listExceptions()).map(({ kind }) => kind)).toEqual(["path"]);
    await addDomain("front.example.test");
    const again = routers().filter(
      ([name, router]) =>
        !name.startsWith("opsifier-except-") &&
        (router as { rule: string }).rule.includes("front.example.test"),
    );
    expect(again.length).toBeGreaterThan(0);
    for (const [, router] of again) {
      expect(router.middlewares).toContain(AUTH);
    }
  });

  it("forgets a domain's exception when the domain takes another name, and keeps it otherwise", async () => {
    const front = await addDomain("front.example.test");
    await addException({ kind: "domain", value: front.id });
    const edit = (host: string, path = "/") =>
      api(`/domains/${front.id}`, "PUT", { host, path, port: 80, https: false });

    expect((await edit("front.example.test", "/shop")).status).toBe(200);
    expect((await listExceptions()).map(({ kind }) => kind)).toEqual(["domain"]);

    expect((await edit("other.example.test")).status).toBe(200);
    expect(await listExceptions()).toEqual([]);
    const renamed = routers().filter(([, router]) =>
      (router as { rule: string }).rule.includes("other.example.test"),
    );
    expect(renamed.length).toBeGreaterThan(0);
    for (const [, router] of renamed) {
      expect(router.middlewares).toContain(AUTH);
    }
  });

  it("refuses the same exception twice, and more than the limit", async () => {
    await addException({ kind: "path", value: "/webform" });
    const twice = await addException({ kind: "path", value: "/webform" });
    expect(twice.status).toBe(409);
    expect(apiErrorOf(twice).code).toBe("basic_auth_exception_exists");
    await addException({ kind: "method", value: "POST", path: "/webform/*" });
    expect((await addException({ kind: "method", value: "POST", path: "/webform/*" })).status).toBe(409);
    expect((await addException({ kind: "method", value: "POST", path: "/contact" })).status).toBe(201);

    const record = findService(context.deps.db, "shop", "web");
    if (record === undefined) {
      throw new Error("The service should exist.");
    }
    const full = Array.from({ length: MAX_BASIC_AUTH_EXCEPTIONS }, (_, index) => ({
      id: `e${index}`,
      kind: "path" as const,
      value: `/p${index}`,
    }));
    saveServiceSpec(
      context.deps.db,
      "shop",
      "web",
      { ...record.spec, basicAuthExceptions: full },
      new Date(),
    );
    const over = await addException({ kind: "method", value: "POST", path: "/webform/*" });
    expect(over.status).toBe(409);
    expect(apiErrorOf(over).code).toBe("basic_auth_exceptions_full");
  });

  it("asks for the password again once an exception is removed", async () => {
    await addDomain("back.example.test");
    const created = await addException({ kind: "ip", value: "203.0.113.0/24" });
    expect(twins().length).toBeGreaterThan(0);

    expect((await api(`/basic-auth-exceptions/${created.body.id}`, "DELETE")).status).toBe(200);

    expect(twins()).toEqual([]);
    expect(await listExceptions()).toEqual([]);
    expect((await api(`/basic-auth-exceptions/${created.body.id}`, "DELETE")).status).toBe(404);
  });

  it("keeps exceptions while the service has no users, when they change nothing", async () => {
    await addDomain("back.example.test");
    const entries = (await api<BasicAuthList>("/basic-auth")).body.entries;
    await api(`/basic-auth/${entries[0]?.id}`, "DELETE");

    expect((await addException({ kind: "method", value: "OPTIONS", path: "/api/*" })).status).toBe(201);
    expect(twins()).toEqual([]);

    await api("/basic-auth", "POST", { ...credentials, username: "again" });
    expect(twins().length).toBeGreaterThan(0);
  });

  it.each([
    [{ kind: "method", value: "CONNECT", path: "/webform/*" }],
    [{ kind: "method", value: "post", path: "/webform/*" }],
    [{ kind: "method", value: "POST" }],
    [{ kind: "method", value: "POST", path: "/*" }],
    [{ kind: "method", value: "POST", path: "/a`) || Host(`evil" }],
    [{ kind: "path", value: "/" }],
    [{ kind: "path", value: "webform" }],
    [{ kind: "path", value: "/a`) || Host(`evil" }],
    [{ kind: "ip", value: "0.0.0.0/0" }],
    [{ kind: "domain", value: "" }],
    [{ kind: "everything", value: "x" }],
    [{ value: "/webform" }],
  ])("refuses %j", async (body) => {
    const result = await addException(body);

    expect(result.status).toBe(400);
    expect(await listExceptions()).toEqual([]);
  });
});
