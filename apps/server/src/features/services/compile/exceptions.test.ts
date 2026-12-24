import type { StoredBasicAuthException } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import {
  BAD_GATEWAY_MIDDLEWARE,
  exceptionOrigin,
  exceptionRouterName,
  NO_METHOD_OVERRIDE_MIDDLEWARE,
  PANEL_SERVICE,
  STOPPED_MIDDLEWARE,
} from "../../../core/proxy";
import { appServiceSpec } from "../spec";
import { type CompiledDomains, compileDomains, type DomainInput, wildcardPriority } from "./domains";
import { exceptionConditions, exemptDomainIds, requestCondition } from "./exceptions";
import { compileService } from "./index";
import { compileMiddlewares, REDIRECT_HTTPS_MIDDLEWARE } from "./middlewares";

const AUTH = "opsifier-auth-shop_web";
const hash = `$2b$10$${"a".repeat(53)}`;
const users = [{ id: "u1", username: "client", passwordHash: hash }];
const rule = "Host(`app.example.test`) && PathPrefix(`/`)";

const plain = (overrides: Partial<DomainInput> = {}): DomainInput => ({
  host: "app.example.test",
  path: "/",
  port: 80,
  https: false,
  ...overrides,
});

const compile = (
  domains: DomainInput[],
  exceptions: readonly string[],
  options: { basicAuth?: typeof users; maintenance?: boolean; stopped?: boolean } = {},
): CompiledDomains =>
  compileDomains({
    qualifiedName: "shop_web",
    domains,
    stopped: options.stopped ?? false,
    middlewares: compileMiddlewares({
      qualifiedName: "shop_web",
      project: "shop",
      service: "web",
      basicAuth: options.basicAuth ?? users,
      maintenance: { enabled: options.maintenance ?? false },
    }),
    exceptions,
  });

const twins = (compiled: CompiledDomains) =>
  Object.keys(compiled.routers).filter((name) => exceptionOrigin(name) !== null);

const POST_WEBFORM = "(Method(`POST`) && PathPrefix(`/webform/`))";

describe("the condition an exception adds", () => {
  it.each([
    ["method", "POST", "/webform/*", POST_WEBFORM],
    ["method", "OPTIONS", "/api/submit", "(Method(`OPTIONS`) && Path(`/api/submit`))"],
    ["path", "/webform", undefined, "Path(`/webform`)"],
    ["path", "/api/*", undefined, "PathPrefix(`/api/`)"],
    ["ip", "203.0.113.0/24", undefined, "ClientIP(`203.0.113.0/24`)"],
    ["ip", "2001:db8::1", undefined, "ClientIP(`2001:db8::1`)"],
  ] as const)("reads the %s %s %s as %s", (kind, value, path, condition) => {
    expect(requestCondition(kind, value, path)).toBe(condition);
  });

  it.each([
    ["method", "POST", undefined],
    ["method", "POST", "/"],
    ["method", "POST", "/*"],
    ["method", "POST", "/a`) || Host(`evil"],
    ["method", "post", "/webform/*"],
    ["method", "CONNECT", "/webform/*"],
    ["method", "POST`) || Host(`evil", "/webform/*"],
    ["path", "/", undefined],
    ["path", "/*", undefined],
    ["path", "webform", undefined],
    ["path", "/a`) || Host(`evil", undefined],
    ["ip", "0.0.0.0/0", undefined],
    ["ip", "not-an-address", undefined],
  ] as const)("lets nothing through for the %s %j on %j", (kind, value, path) => {
    expect(requestCondition(kind, value, path)).toBeNull();
  });

  it("keeps one condition per request kind, skips domains, and drops what can't be read", () => {
    const stored: StoredBasicAuthException[] = [
      { id: "a", kind: "method", value: "POST", path: "/webform/*" },
      { id: "b", kind: "path", value: "/api/*" },
      { id: "c", kind: "domain", value: "domain-id" },
      { id: "d", kind: "method", value: "POST", path: "/webform/*" },
      { id: "e", kind: "ip", value: "0.0.0.0/0" },
      { id: "f", kind: "method", value: "OPTIONS" },
    ];

    expect(exceptionConditions(stored)).toEqual([POST_WEBFORM, "PathPrefix(`/api/`)"]);
    expect([...exemptDomainIds(stored)]).toEqual(["domain-id"]);
  });

  it("names a twin after the route it was made from, and reads that back", () => {
    expect(exceptionRouterName("https-shop_web-0")).toBe("opsifier-except-https-shop_web-0");
    expect(exceptionOrigin("opsifier-except-https-shop_web-0")).toBe("https-shop_web-0");
    expect(exceptionOrigin("https-shop_web-0")).toBeNull();
    expect(exceptionOrigin("opsifier-except-")).toBeNull();
  });

  it("reads each exception of a service on its own, and leaves out one it can't read", () => {
    const spec = appServiceSpec.parse({
      basicAuthExceptions: [
        { id: "a", kind: "header", value: "X-Front: 1" },
        { id: "b", kind: "path", value: "/api/*" },
        "damaged",
      ],
    });

    expect(spec.basicAuthExceptions).toEqual([{ id: "b", kind: "path", value: "/api/*" }]);
  });
});

describe("the routes an exception adds", () => {
  it("gives each route one twin for all its conditions, just above it, with everything but the password", () => {
    const compiled = compile([plain()], ["PathPrefix(`/api/`)", "ClientIP(`203.0.113.7`)"]);

    expect(compiled.routers["http-shop_web-0"]?.middlewares).toEqual([BAD_GATEWAY_MIDDLEWARE, AUTH]);
    expect(twins(compiled)).toEqual(["opsifier-except-http-shop_web-0"]);
    expect(compiled.routers["opsifier-except-http-shop_web-0"]).toEqual({
      rule: `(${rule}) && (PathPrefix(\`/api/\`) || ClientIP(\`203.0.113.7\`))`,
      entryPoints: ["web"],
      service: "shop_web-0",
      priority: rule.length + 1,
      middlewares: [BAD_GATEWAY_MIDDLEWARE],
    });
  });

  it("takes the method override headers off a twin that lets a method through", () => {
    const compiled = compile([plain()], [POST_WEBFORM, "ClientIP(`203.0.113.7`)"]);

    expect(compiled.routers["opsifier-except-http-shop_web-0"]).toMatchObject({
      rule: `(${rule}) && (${POST_WEBFORM} || ClientIP(\`203.0.113.7\`))`,
      middlewares: [NO_METHOD_OVERRIDE_MIDDLEWARE, BAD_GATEWAY_MIDDLEWARE],
    });
  });

  it("adds nothing while the service has no users", () => {
    const compiled = compile([plain()], [POST_WEBFORM], { basicAuth: [] });

    expect(twins(compiled)).toEqual([]);
    expect(compiled.routers["http-shop_web-0"]?.middlewares).toEqual([BAD_GATEWAY_MIDDLEWARE]);
  });

  it("adds nothing without an exception", () => {
    expect(twins(compile([plain({ https: true })], []))).toEqual([]);
  });

  it("leaves the route that sends to HTTPS alone, and twins the HTTPS one with its certificate", () => {
    const compiled = compile([plain({ https: true })], [POST_WEBFORM]);

    expect(twins(compiled)).toEqual(["opsifier-except-https-shop_web-0"]);
    expect(compiled.routers["http-shop_web-0"]?.middlewares?.[0]).toBe(REDIRECT_HTTPS_MIDDLEWARE);
    expect(compiled.routers["opsifier-except-https-shop_web-0"]).toMatchObject({
      entryPoints: ["websecure"],
      tls: compiled.routers["https-shop_web-0"]?.tls,
      middlewares: [NO_METHOD_OVERRIDE_MIDDLEWARE, BAD_GATEWAY_MIDDLEWARE],
    });
  });

  it("leaves the route that sends on to another hostname alone, which asks nobody for a password", () => {
    const moved = plain({ https: true, redirectTo: "new.example.test" });

    expect(twins(compile([moved], [POST_WEBFORM]))).toEqual([]);
  });

  it("stays one above a wildcard's own priority, below every exact host", () => {
    const compiled = compile([plain({ wildcard: true, certificateResolver: "cloudflare" })], [POST_WEBFORM]);
    const priority = compiled.routers["http-shop_web-0"]?.priority ?? 0;

    expect(compiled.routers["opsifier-except-http-shop_web-0"]?.priority).toBe(priority + 1);
    expect(priority + 1).toBeLessThan(30);
  });

  it("keeps a deeper path of a wildcard ahead of the root's twin, and of that twin's exemption", () => {
    const compiled = compile(
      [plain({ wildcard: true }), plain({ wildcard: true, path: "/api" })],
      ["PathPrefix(`/api/hooks/`)"],
    );
    const rootTwin = compiled.routers["opsifier-except-http-shop_web-0"]?.priority ?? 0;

    expect(compiled.routers["http-shop_web-1"]?.priority).toBeGreaterThan(rootTwin + 1);
  });

  it("ranks wildcard paths three apart, under every exact host even with two notches on top", () => {
    expect(["/", "/api", "/api/v1"].map(wildcardPriority)).toEqual([3, 6, 9]);
    expect(wildcardPriority(`/${"a/".repeat(20)}b`) + 2).toBeLessThan(30);
  });

  it("keeps a deeper path of the same host ahead of the root's twin, and of that twin's exemption", () => {
    const compiled = compile([plain(), plain({ path: "/api" })], [POST_WEBFORM]);
    const rootTwin = compiled.routers["opsifier-except-http-shop_web-0"]?.priority ?? 0;
    const deeper = compiled.routers["http-shop_web-1"]?.rule.length ?? 0;

    expect(deeper).toBeGreaterThan(rootTwin + 1);
    expect(compiled.routers["opsifier-except-http-shop_web-1"]?.priority).toBe(deeper + 1);
  });

  it("never asks for the password on a domain an exception names, and gives it no twin", () => {
    const compiled = compile(
      [plain(), plain({ host: "front.example.test", skipBasicAuth: true })],
      [POST_WEBFORM],
    );

    expect(compiled.routers["http-shop_web-1"]?.middlewares).toEqual([BAD_GATEWAY_MIDDLEWARE]);
    expect(twins(compiled)).toEqual(["opsifier-except-http-shop_web-0"]);
  });

  it("keeps the stopped page and the maintenance page on a twin", () => {
    const stopped = compile([plain()], ["PathPrefix(`/api/`)"], { stopped: true });
    expect(stopped.routers["opsifier-except-http-shop_web-0"]?.middlewares).toEqual([
      BAD_GATEWAY_MIDDLEWARE,
      STOPPED_MIDDLEWARE,
    ]);

    const maintenance = compile([plain()], ["PathPrefix(`/api/`)"], { maintenance: true });
    expect(maintenance.routers["opsifier-except-http-shop_web-0"]).toMatchObject({
      service: PANEL_SERVICE,
      middlewares: [BAD_GATEWAY_MIDDLEWARE, "opsifier-maintenance-shop_web"],
    });
  });
});

describe("a service's exceptions, compiled", () => {
  const spec = (basicAuthExceptions: StoredBasicAuthException[]) => ({
    ...appServiceSpec.parse({}),
    basicAuth: [{ id: "u1", username: "client", passwordHash: hash, sealedPassword: null }],
    basicAuthExceptions,
  });
  const routers = (basicAuthExceptions: StoredBasicAuthException[]) =>
    compileService({
      project: { name: "shop" },
      service: { name: "web", spec: spec(basicAuthExceptions) },
      env: { project: "", service: "" },
      domains: [
        { id: "back", host: "back.example.test", path: "/", port: 80, https: false, primary: true },
        { id: "front", host: "front.example.test", path: "/", port: 80, https: false, primary: false },
      ],
      dataDir: "/var/lib/opsifier",
      forceUpdate: 0,
    }).proxyConfig.http.routers as Record<string, { middlewares?: string[]; rule: string }>;

  it("starts out with every route asking for the password", () => {
    const compiled = routers([]);

    expect(Object.keys(compiled)).toEqual(["http-shop_web-0", "http-shop_web-1"]);
    for (const router of Object.values(compiled)) {
      expect(router.middlewares).toContain(AUTH);
    }
  });

  it("finds a domain by its id, and twins the others' routes for a method", () => {
    const compiled = routers([
      { id: "x", kind: "domain", value: "front" },
      { id: "y", kind: "method", value: "POST", path: "/webform/*" },
    ]);

    expect(compiled["http-shop_web-0"]?.middlewares).toContain(AUTH);
    expect(compiled["http-shop_web-1"]?.middlewares).not.toContain(AUTH);
    expect(Object.keys(compiled).filter((name) => exceptionOrigin(name) !== null)).toEqual([
      "opsifier-except-http-shop_web-0",
    ]);
  });

  it("does nothing for a domain that is gone", () => {
    const compiled = routers([{ id: "x", kind: "domain", value: "deleted" }]);

    for (const router of Object.values(compiled)) {
      expect(router.middlewares).toContain(AUTH);
    }
  });
});
