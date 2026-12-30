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
import {
  exceptionConditions,
  exemptDomainIds,
  isRequestCondition,
  requestCondition,
  ruleWithoutAddresses,
} from "./exceptions";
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

/** What an encoded percent sign may not be followed by, for a site that undoes an address twice. */
const UNDONE_AGAIN = [
  "(?:[01]|%3[01])",
  "(?:2|%32)(?:[5ef]|%35|%[46][56])",
  "(?:3|%33)(?:b|%[46]2)",
  "(?:5|%35)(?:c|%[46]3)",
  "(?:7|%37)(?:f|%[46]6)",
  "(?:[0-9a-f]|%3[0-9]|%[46][1-6])?%25",
  "u[0-9a-f]{4}",
].join("|");
const WAY_OUT = String.raw`(?i)/\.\.|;|\\|[[:cntrl:]]|%(?:[01]|2[ef]|3b|5c|7f|25(?:${UNDONE_AGAIN}))`;

/** Everything under a folder, but an address the site could read as one outside it. */
const under = (folder: string) => `(PathPrefix(\`${folder}\`) && !PathRegexp(\`${WAY_OUT}\`))`;
const POST_WEBFORM = `(Method(\`POST\`) && ${under("/webform/")})`;

describe("the condition an exception adds", () => {
  it.each([
    ["method", "POST", "/webform/*", POST_WEBFORM],
    ["method", "OPTIONS", "/api/submit", "(Method(`OPTIONS`) && Path(`/api/submit`))"],
    ["path", "/webform", undefined, "Path(`/webform`)"],
    ["path", "/api/*", undefined, under("/api/")],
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

    expect(exceptionConditions(stored)).toEqual([POST_WEBFORM, under("/api/")]);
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

describe("a folder an exception opens", () => {
  const [, folder = "", wayOut = ""] =
    /^\(PathPrefix\(`(.*)`\) && !PathRegexp\(`(.*)`\)\)$/.exec(under("/files/")) ?? [];
  const held = new RegExp(wayOut.replace("(?i)", "").replace("[[:cntrl:]]", "[\\x00-\\x1f\\x7f]"), "i");
  const opens = (address: string) => address.startsWith(folder) && !held.test(address);
  /** As Traefik compares an address: decoded, but for the characters that have a meaning of their own in one. */
  const compared = (address: string) =>
    address.replace(/(?:%(?!2[1346-9a-cf5]|3[abdf]|40|5[bd])[0-9a-f]{2})+/gi, decodeURIComponent);

  it.each([
    "/files/image.png",
    "/files/folder/a%20b.png",
    "/files/a..b.png",
    "/files/a.%20.b.png",
    "/files/%C3%A9t%C3%A9.jpg",
    "/files/a%2Bb%40c%3D.png",
    "/files/.well-known/thing",
    // Names that hold a percent sign: a discount, and files saved under the address they came from.
    "/files/20%25.jpg",
    "/files/20%25%20off.png",
    "/files/100%25%C3%A9t%C3%A9.jpg",
    "/files/LOGO%2520-%2520SHOP%201_0.png",
    "/files/L%25E2%2580%2599atelier.pdf",
  ])("lets %s through", (address) => {
    expect(opens(address)).toBe(true);
    expect(opens(compared(address))).toBe(true);
  });

  it.each([
    "/files/../robots.txt",
    "/files/..%2f..%2frobots.txt",
    "/files/a/..%2F..%2Findex.php",
    "/files/%2e%2e%2frobots.txt",
    "/files/..%5crobots.txt",
    "/files/..\\robots.txt",
    "/files/%252e%252e%252frobots.txt",
    "/files/%252E%252E/robots.txt",
    "/files/%25252e%25252e%25252frobots.txt",
    "/files/%25%32%65%25%32%65%25%32%66robots.txt",
    "/files/%252%65%252%65/robots.txt",
    "/files/%25%32e%25%32e/robots.txt",
    "/files/..%255crobots.txt",
    "/files/..%25%35%63robots.txt",
    "/files/..%253b/robots.txt",
    "/files/%2500/robots.txt",
    "/files/.%25%30%39./robots.txt",
    "/files/.%257f./robots.txt",
    "/files/%25%2532e%25%2532e/robots.txt",
    "/files/%252%2565%252%2565/robots.txt",
    "/files/%25u002e%25u002e/robots.txt",
    "/files/..;/robots.txt",
    "/files/..%3b/robots.txt",
    "/files/a;/..%3Bx/robots.txt",
    "/files/%00/robots.txt",
    "/files/.%09./robots.txt",
    "/files/.%0a./robots.txt",
    "/files/.%7f./robots.txt",
  ])("still asks for the password at %s", (address) => {
    expect(opens(address)).toBe(false);
    expect(opens(compared(address))).toBe(false);
  });

  it("holds back every address that leaves the folder once undone, however many times", () => {
    const undo = (address: string) =>
      address.replace(/%([0-9a-f]{2})/gi, (_, code: string) =>
        String.fromCharCode(Number.parseInt(code, 16)),
      );
    const leaves = (address: string) => {
      const rest = address.slice("/files".length);
      return (
        [...rest].some((char) => char < " " || char === "\u007f" || char === "\\" || char === ";") ||
        rest.includes("/..") ||
        rest.includes("../")
      );
    };
    const leavesOnceUndone = (address: string) => {
      let read = address;
      for (let times = 0; times < 6; times += 1) {
        if (leaves(read)) {
          return true;
        }
        read = undo(read);
      }
      return false;
    };
    const pieces = [
      "%25",
      "%32",
      "%33",
      "%35",
      "%65",
      "%66",
      "%62",
      "%30",
      "2",
      "3",
      "5",
      "e",
      "f",
      "b",
      "0",
    ];
    const after = (left: number): string[] =>
      left === 0 ? [""] : ["", ...pieces.flatMap((piece) => after(left - 1).map((rest) => piece + rest))];

    // Twice, so that a dot makes the two of a segment.
    const addresses = [...new Set(after(4))].map((rest) => `/files/%25${rest}%25${rest}/robots.txt`);
    const leaving = addresses.filter(leavesOnceUndone);
    expect(leaving.length).toBeGreaterThan(5000);
    expect(leaving.filter((address) => opens(address) || opens(compared(address)))).toEqual([]);
    // The rule is not simply to hold back every one of them.
    expect(addresses.filter((address) => opens(address)).length).toBeGreaterThan(5000);
  });
});

describe("reading a condition back", () => {
  it.each([
    ["path", "/webform", undefined],
    ["path", "/api/*", undefined],
    ["ip", "203.0.113.0/24", undefined],
    ["method", "POST", "/webform"],
    ["method", "OPTIONS", "/webform/*"],
  ] as const)("knows the one of the %s %s on %s", (kind, value, path) => {
    expect(isRequestCondition(requestCondition(kind, value, path) ?? "")).toBe(true);
  });

  it.each([
    // As versions up to 0.45.0 wrote a folder's.
    "PathPrefix(`/api/`)",
    "(Method(`POST`) && PathPrefix(`/webform/`))",
    "PathPrefix(`/`)",
    under("/"),
    under("/api"),
    "(PathPrefix(`/api/`) && !PathRegexp(`nothing`))",
    `${under("/api/")} || Path(\`/admin\`)`,
    `(${under("/api/")})`,
    "Path(`/`)",
    "Path(`/a`) || Path(`/b`)",
    "ClientIP(`0.0.0.0/0`)",
    "Method(`POST`)",
    "(Method(`CONNECT`) && Path(`/webform`))",
    "(Method(`POST`) && ClientIP(`203.0.113.7`))",
    "",
  ])("doesn't take %j for one", (condition) => {
    expect(isRequestCondition(condition)).toBe(false);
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

  it.each([
    [["ClientIP(`127.0.0.1`)"], null],
    [["ClientIP(`127.0.0.1`)", "ClientIP(`2001:db8::/32`)"], null],
    [["ClientIP(`127.0.0.1`)", POST_WEBFORM], [POST_WEBFORM]],
    [
      [POST_WEBFORM, "ClientIP(`127.0.0.1`)", "ClientIP(`::1`)", under("/api/")],
      [POST_WEBFORM, under("/api/")],
    ],
    [["Path(`/a`)"], ["Path(`/a`)"]],
  ])("keeps all but the addresses of %j for visitors another server passes on", (conditions, kept) => {
    const ruleOf = (some: readonly string[]) =>
      compile([plain()], some).routers["opsifier-except-http-shop_web-0"]?.rule ?? "";
    expect(ruleWithoutAddresses(ruleOf(conditions))).toBe(kept === null ? null : ruleOf(kept));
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
