import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  ASKED_THERE_PREFIX,
  BASE_FILE,
  NO_METHOD_OVERRIDE_MIDDLEWARE,
  renderBaseConfig,
} from "../../../core/proxy";
import { compileDomains } from "./domains";
import { requestCondition } from "./exceptions";
import { compileMiddlewares } from "./middlewares";
import {
  auditRoutingFiles,
  EXEMPT_ROUTER_PREFIX,
  GATE_CHECK_MIDDLEWARE,
  GATE_MIDDLEWARE,
  GATE_STRIP_MIDDLEWARE,
  NOINDEX_MIDDLEWARE,
  PASS_BASIC_ROUTER_PREFIX,
  PASS_ROUTER_PREFIX,
  type ProtectionPlan,
  protectBaseConfig,
  protectRoutingFile,
  protectServiceConfig,
  ROBOTS_ROUTER_PREFIX,
  ROBOTS_TAG,
  ROBOTS_TXT_PATH,
  soleHost,
  stripProtection,
} from "./protection";

const HOST = "app.example.test";
const rule = `Host(\`${HOST}\`) && PathPrefix(\`/\`)`;
const tls = { certResolver: "letsencrypt", domains: [{ main: HOST }] };

/** Two entry points for one domain, as `compileDomains` writes them. */
const appConfig = () => ({
  http: {
    routers: {
      "http-shop_web-0": {
        rule,
        entryPoints: ["web"],
        service: "shop_web-0",
        middlewares: ["opsifier-redirect-https", "opsifier-error-bad-gateway"],
      },
      "https-shop_web-0": {
        rule,
        entryPoints: ["websecure"],
        service: "shop_web-0",
        middlewares: ["opsifier-error-bad-gateway"],
        tls,
      },
    },
    services: {
      "shop_web-0": { loadBalancer: { passHostHeader: true, servers: [{ url: "http://shop_web:80/" }] } },
    },
  },
});

const on: ProtectionPlan = { enabled: true, users: ["alice:$2y$10$hash"], exemptions: [] };
const production: ProtectionPlan = { enabled: false, users: [], exemptions: [] };

type Routed = {
  http: {
    routers: Record<
      string,
      {
        rule: string;
        middlewares?: string[];
        priority?: number;
        service: string;
        entryPoints?: string[];
        tls?: unknown;
      }
    >;
    middlewares?: Record<string, unknown>;
  };
};
const protect = (config: unknown, plan: ProtectionPlan = on) =>
  protectServiceConfig(config, plan) as unknown as Routed;

describe("protecting a service's routes", () => {
  it("puts the header first and the gate on every route, after a redirect so credentials are not asked over HTTP", () => {
    const { http } = protect(appConfig());

    expect(http.routers["http-shop_web-0"]?.middlewares).toEqual([
      NOINDEX_MIDDLEWARE,
      "opsifier-redirect-https",
      GATE_MIDDLEWARE,
      "opsifier-error-bad-gateway",
    ]);
    expect(http.routers["https-shop_web-0"]?.middlewares).toEqual([
      NOINDEX_MIDDLEWARE,
      GATE_MIDDLEWARE,
      "opsifier-error-bad-gateway",
    ]);
  });

  it("gives every host its own robots.txt route per entry point, above any rule and outside the gate", () => {
    const { http } = protect(appConfig());
    const robots = http.routers[`${ROBOTS_ROUTER_PREFIX}https-shop_web-0`];

    expect(robots).toMatchObject({
      rule: `Host(\`${HOST}\`) && Path(\`/robots.txt\`)`,
      priority: 1_000_000,
      entryPoints: ["websecure"],
      service: "opsifier-panel",
      tls,
    });
    expect(robots?.middlewares).toContain(NOINDEX_MIDDLEWARE);
    expect(robots?.middlewares).not.toContain(GATE_MIDDLEWARE);
    expect(http.routers[`${ROBOTS_ROUTER_PREFIX}http-shop_web-0`]?.entryPoints).toEqual(["web"]);
  });

  it("makes one robots.txt route per host even when a host has several paths", () => {
    const config = appConfig();
    const routers = config.http.routers as Record<string, unknown>;
    routers["https-shop_web-1"] = {
      rule: `Host(\`${HOST}\`) && PathPrefix(\`/api\`)`,
      entryPoints: ["websecure"],
      service: "shop_web-1",
      tls,
    };
    const robots = Object.keys(protect(config).http.routers).filter((name) =>
      name.startsWith(ROBOTS_ROUTER_PREFIX),
    );

    expect(robots).toHaveLength(2);
  });

  it("is idempotent, and protecting then stripping gives back the original", () => {
    const once = protect(appConfig());
    const twice = protect(once);

    expect(twice).toEqual(once);
    expect(stripProtection(once)).toEqual(appConfig());
  });

  it("adds nothing on production, and takes earlier protection off", () => {
    const already = protect(appConfig());

    expect(protect(appConfig(), production)).toEqual(appConfig());
    expect(protect(already, production)).toEqual(appConfig());
  });

  it("protects a wildcard and keeps its priority rule", () => {
    const { http } = protect({
      http: {
        routers: {
          "https-shop_w-0": {
            rule: "HostRegexp(`^[a-z0-9-]+\\.example\\.test$`) && PathPrefix(`/`)",
            priority: 3,
            entryPoints: ["websecure"],
            service: "s",
          },
        },
      },
    });

    expect(http.routers["https-shop_w-0"]?.priority).toBe(3);
    expect(http.routers[`${ROBOTS_ROUTER_PREFIX}https-shop_w-0`]?.rule).toBe(
      "HostRegexp(`^[a-z0-9-]+\\.example\\.test$`) && Path(`/robots.txt`)",
    );
  });

  it("covers every host of a rule with several", () => {
    const { http } = protect({
      http: {
        routers: {
          multi: { rule: "Host(`a.example.test`) || Host(`b.example.test`)", service: "s" },
        },
      },
    });

    expect(http.routers[`${ROBOTS_ROUTER_PREFIX}multi`]?.rule).toBe(
      "(Host(`a.example.test`) || Host(`b.example.test`)) && Path(`/robots.txt`)",
    );
  });

  it("still gives a robots.txt route to a rule with no host", () => {
    const { http } = protect({ http: { routers: { all: { rule: "PathPrefix(`/x`)", service: "s" } } } });

    expect(http.routers[`${ROBOTS_ROUTER_PREFIX}all`]?.rule).toBe("Path(`/robots.txt`)");
  });

  it("refuses raw TCP routes, which basic auth cannot reach", () => {
    expect(() =>
      protect({ http: {}, tcp: { routers: { db: { rule: "HostSNI(`*`)", service: "s" } } } }),
    ).toThrow(/tcp route can't be protected/);
    expect(() => protect({ tcp: { routers: {} } }, production)).not.toThrow();
  });

  it("keeps a service's own basic auth working behind one gate that also accepts its users", () => {
    const { http } = protect({
      http: {
        routers: { r: { rule, service: "s", middlewares: ["own-auth"], entryPoints: ["web"] } },
        middlewares: { "own-auth": { basicAuth: { users: ["bob:$2y$10$own"], removeHeader: true } } },
      },
    });

    const gate = `${GATE_MIDDLEWARE}-r`;
    expect(http.routers.r?.middlewares).toEqual([NOINDEX_MIDDLEWARE, gate, "own-auth"]);
    expect(http.middlewares?.[gate]).toMatchObject({
      basicAuth: { users: ["alice:$2y$10$hash", "bob:$2y$10$own"], removeHeader: false },
    });
    expect(http.middlewares?.["own-auth"]).toEqual({
      basicAuth: { users: ["bob:$2y$10$own"], removeHeader: true },
    });
  });

  it("locks the gate when there are no credentials, instead of publishing the route open", () => {
    const { http } = protect(protectBaseConfig({ http: { routers: {} } }, { ...on, users: [] }), {
      ...on,
      users: [],
    });
    const base = protectBaseConfig({ http: { routers: {} } }, { ...on, users: [] }) as Routed;

    expect(http.routers).toEqual({});
    expect(base.http.middlewares?.[GATE_MIDDLEWARE]).toMatchObject({
      basicAuth: { users: [expect.stringMatching(/^locked:\$2y\$10\$\*{53}$/)] },
    });
  });
});

describe("a name that sends its visitors on to another", () => {
  const remember = { address: "http://opsifier:3000/gate", tokensFor: () => ["0".repeat(64)] };
  const moved = () =>
    compileDomains({
      qualifiedName: "shop_web",
      domains: [{ host: HOST, path: "/", port: 80, https: true, redirectTo: "new.example.test" }],
      stopped: false,
      middlewares: compileMiddlewares({ qualifiedName: "shop_web" }),
    });

  it("does so before the server's password, which stays behind it", () => {
    const { routers, services, middlewares } = moved();
    const config = { http: { routers, services, middlewares } };
    const plan: ProtectionPlan = { ...on, remember };
    const made = protect(config, plan).http.routers;

    expect(made["https-shop_web-0"]?.middlewares).toEqual([
      NOINDEX_MIDDLEWARE,
      "opsifier-send-on-shop_web-0",
      GATE_MIDDLEWARE,
      "opsifier-error-bad-gateway",
    ]);
    // Nobody signs in there: no way past the gate is made for a browser it remembers, nor for a pass.
    expect(Object.keys(made).sort()).toEqual([
      "http-shop_web-0",
      "https-shop_web-0",
      `${ROBOTS_ROUTER_PREFIX}http-shop_web-0`,
      `${ROBOTS_ROUTER_PREFIX}https-shop_web-0`,
    ]);

    const base = protectBaseConfig(parse(renderBaseConfig({ panelHost: "panel.example.test" })), plan);
    const { domains } = auditRoutingFiles(
      [
        { file: BASE_FILE, config: base },
        { file: "shop__web.yaml", config: protectServiceConfig(config, plan) },
      ],
      true,
    );
    expect(domains).toEqual([
      { host: HOST, path: "/", wildcard: false, file: "shop__web.yaml", protected: true },
    ]);
  });
});

describe("the gate remembering a browser", () => {
  const TOKENS = ["a".repeat(64), "b".repeat(64), "c".repeat(64)];
  const asked: string[] = [];
  const remembering: ProtectionPlan = {
    ...on,
    remember: {
      address: "http://opsifier:3000/api/proxy-pages/gate",
      tokensFor: (host) => {
        asked.push(host);
        return TOKENS;
      },
    },
  };
  const cookie = `HeaderRegexp(\`Cookie\`, \`(?:^|;\\s*)opsifier_gate=(?:${TOKENS.join("|")})(?:;|$)\`)`;
  const basic = "HeaderRegexp(`Authorization`, `(?i)^basic\\b`)";
  const twins = (routers: Record<string, unknown>) =>
    Object.keys(routers).filter(
      (name) => name.startsWith(PASS_ROUTER_PREFIX) || name.startsWith(PASS_BASIC_ROUTER_PREFIX),
    );

  it("has the panel check the password, and lets the gate's cookie through on two twin routes", () => {
    const { http } = protect(appConfig(), remembering);

    expect(http.routers["https-shop_web-0"]?.middlewares).toEqual([
      NOINDEX_MIDDLEWARE,
      GATE_CHECK_MIDDLEWARE,
      GATE_STRIP_MIDDLEWARE,
      "opsifier-error-bad-gateway",
    ]);
    // Without the gate's password, the request goes on as it came, a token of the site's own included.
    expect(http.routers[`${PASS_ROUTER_PREFIX}https-shop_web-0`]).toEqual({
      rule: `(${rule}) && ${cookie} && !${basic}`,
      priority: rule.length + 1,
      entryPoints: ["websecure"],
      service: "shop_web-0",
      middlewares: [NOINDEX_MIDDLEWARE, "opsifier-error-bad-gateway"],
      tls,
    });
    // With it, the password is taken off before the site sees it.
    expect(http.routers[`${PASS_BASIC_ROUTER_PREFIX}https-shop_web-0`]).toEqual({
      rule: `(${rule}) && ${cookie} && ${basic}`,
      priority: rule.length + 1,
      entryPoints: ["websecure"],
      service: "shop_web-0",
      middlewares: [NOINDEX_MIDDLEWARE, GATE_STRIP_MIDDLEWARE, "opsifier-error-bad-gateway"],
      tls,
    });
    // A route that sends to HTTPS asks nothing: it has no twin.
    expect(http.routers["http-shop_web-0"]?.middlewares).toEqual([
      NOINDEX_MIDDLEWARE,
      "opsifier-redirect-https",
      GATE_MIDDLEWARE,
      "opsifier-error-bad-gateway",
    ]);
    expect(twins(http.routers)).toEqual([
      `${PASS_ROUTER_PREFIX}https-shop_web-0`,
      `${PASS_BASIC_ROUTER_PREFIX}https-shop_web-0`,
    ]);
  });

  it("takes the values of the route's one host, as Traefik matches it", () => {
    asked.length = 0;
    protect(
      { http: { routers: { r: { rule: "Host(`Shop.Example.test.`) && PathPrefix(`/`)", service: "s" } } } },
      remembering,
    );

    expect(asked).toEqual(["shop.example.test"]);
    expect(soleHost("Host(`a.example.test`) && (Path(`/api`) || PathPrefix(`/api/`))")).toBe(
      "a.example.test",
    );
    expect(soleHost("PathPrefix(`/`) && Host(`a.example.test`)")).toBe("a.example.test");
  });

  it("defines the check and the stripping once, in the base file", () => {
    const base = protectBaseConfig({ http: { routers: {} } }, remembering) as Routed;

    expect(base.http.middlewares?.[GATE_CHECK_MIDDLEWARE]).toEqual({
      forwardAuth: {
        address: "http://opsifier:3000/api/proxy-pages/gate",
        trustForwardHeader: false,
        addAuthCookiesToResponse: ["opsifier_gate"],
      },
    });
    expect(base.http.middlewares?.[GATE_STRIP_MIDDLEWARE]).toEqual({
      headers: { customRequestHeaders: { Authorization: "" } },
    });
  });

  it("stays just above its own route, even when that route has a priority of its own", () => {
    const { http } = protect(
      { http: { routers: { w: { rule, service: "s", priority: 7, entryPoints: ["websecure"] } } } },
      remembering,
    );

    expect(http.routers[`${PASS_ROUTER_PREFIX}w`]?.priority).toBe(8);
    expect(http.routers[`${PASS_BASIC_ROUTER_PREFIX}w`]?.priority).toBe(8);
  });

  it.each([
    ["a domain with all its subdomains", "HostRegexp(`^[a-z0-9-]+\\.example\\.test$`) && PathPrefix(`/`)"],
    ["two domains", "Host(`a.example.test`) || Host(`b.example.test`)"],
    ["a host only on one side of an or", "Host(`a.example.test`) && Path(`/a`) || Path(`/b`)"],
    ["a host it excludes", "!Host(`a.example.test`) && PathPrefix(`/`)"],
    ["a second host further in", "Host(`a.example.test`) && (Host(`b.example.test`) || Path(`/`))"],
    ["no host", "PathPrefix(`/`)"],
    ["an unbalanced parenthesis", "Host(`a.example.test`)) || (PathPrefix(`/`)"],
    ["a comment", "/* ( */ Host(`a.example.test`)) || (Path(`/`) /* ) */"],
    ["double quotes", 'Host("a.example.test")'],
    ["an address rather than a name", "Host(`203.0.113.7`)"],
  ])("gives no twin to a rule with %s, which keeps Traefik's own gate", (_, odd) => {
    const { http } = protect({ http: { routers: { r: { rule: odd, service: "s" } } } }, remembering);

    expect(http.routers.r?.middlewares).toEqual([NOINDEX_MIDDLEWARE, GATE_MIDDLEWARE]);
    expect(twins(http.routers)).toEqual([]);
  });

  it("gives no twin to a route written in Traefik's older rule syntax", () => {
    const { http } = protect(
      { http: { routers: { r: { rule, service: "s", ruleSyntax: "v2" } } } },
      remembering,
    );

    expect(twins(http.routers)).toEqual([]);
  });

  it("gives no exemption to a rule that could end up wider in parentheses", () => {
    const { http } = protect(
      {
        http: {
          routers: { r: { rule: "Host(`a.example.test`)) || (Host(`b.example.test`)", service: "s" } },
        },
      },
      { ...on, exemptions: [{ kind: "path", value: "/hooks" }] },
    );

    expect(Object.keys(http.routers).filter((name) => name.startsWith(EXEMPT_ROUTER_PREFIX))).toEqual([]);
  });

  it("leaves a route with users of its own, and a locked gate, as they were", () => {
    const own = protect(
      {
        http: {
          routers: { r: { rule, service: "s", middlewares: ["own-auth"], entryPoints: ["websecure"] } },
          middlewares: { "own-auth": { basicAuth: { users: ["bob:$2y$10$own"] } } },
        },
      },
      remembering,
    );
    expect(own.http.routers.r?.middlewares).toEqual([NOINDEX_MIDDLEWARE, `${GATE_MIDDLEWARE}-r`, "own-auth"]);
    expect(twins(own.http.routers)).toEqual([]);

    const locked = protect(appConfig(), { ...remembering, users: [] });
    expect(locked.http.routers["https-shop_web-0"]?.middlewares).toContain(GATE_MIDDLEWARE);
    expect(twins(locked.http.routers)).toEqual([]);

    const odd = protect(appConfig(), {
      ...remembering,
      remember: { address: "x", tokensFor: () => [TOKENS[0] as string, "not-hex`)"] },
    });
    expect(twins(odd.http.routers)).toEqual([]);
  });

  it("is idempotent, strips back to the original, and counts as protected", () => {
    const once = protectServiceConfig(appConfig(), remembering);

    expect(protectServiceConfig(once, remembering)).toEqual(once);
    expect(stripProtection(once)).toEqual(appConfig());
    const audit = auditRoutingFiles(
      [
        { file: BASE_FILE, config: protectBaseConfig({ http: { routers: {} } }, remembering) },
        { file: "shop__web.yaml", config: once },
      ],
      true,
    );
    expect(audit.domains).toEqual([
      { host: HOST, path: "/", wildcard: false, file: "shop__web.yaml", protected: true },
    ]);
  });

  it("counts a domain as open when a way past the gate is wider than its route", () => {
    const base = { file: BASE_FILE, config: protectBaseConfig({ http: { routers: {} } }, remembering) };
    const audited = (change: (routers: Record<string, { rule: string }>) => void) => {
      const config = protectServiceConfig(appConfig(), {
        ...remembering,
        exemptions: [{ kind: "path", value: "/hooks" }],
      }) as unknown as Routed;
      change(config.http.routers);
      return auditRoutingFiles([base, { file: "shop__web.yaml", config }], true).domains[0]?.protected;
    };
    const twin = `${PASS_ROUTER_PREFIX}https-shop_web-0`;
    const exempt = `${EXEMPT_ROUTER_PREFIX}https-shop_web-0-0`;

    expect(audited(() => {})).toBe(true);
    // A twin that no longer asks for the cookie.
    expect(
      audited((routers) => {
        (routers[twin] as { rule: string }).rule = `(${rule}) && !${basic}`;
      }),
    ).toBe(false);
    // A twin whose route is gone.
    expect(
      audited((routers) => {
        delete routers["https-shop_web-0"];
      }),
    ).toBe(false);
    // An exemption wider than its route.
    expect(
      audited((routers) => {
        (routers[exempt] as { rule: string }).rule = `(${rule}) || Path(\`/hooks\`)`;
      }),
    ).toBe(false);
    // An exemption for a folder as versions up to 0.45.0 wrote it, which had a way out.
    expect(
      audited((routers) => {
        (routers[exempt] as { rule: string }).rule = `(${rule}) && PathPrefix(\`/hooks/\`)`;
      }),
    ).toBe(false);
  });
});

describe("exemptions", () => {
  const withExemption = (kind: "path" | "ip" | "method", value: string, path?: string) =>
    protect(appConfig(), { ...on, exemptions: [{ kind, value, ...(path === undefined ? {} : { path }) }] });

  it("adds a route for an exact path that needs no credentials but keeps the header", () => {
    const { http } = withExemption("path", "/healthz");
    const exempt = http.routers[`${EXEMPT_ROUTER_PREFIX}https-shop_web-0-0`];

    expect(exempt?.rule).toBe(`(${rule}) && Path(\`/healthz\`)`);
    expect(exempt?.middlewares).toEqual([NOINDEX_MIDDLEWARE, "opsifier-error-bad-gateway"]);
    expect(exempt?.priority).toBe(rule.length + 1);
  });

  it("turns /hooks/* into a prefix", () => {
    expect(
      withExemption("path", "/hooks/*").http.routers[`${EXEMPT_ROUTER_PREFIX}http-shop_web-0-0`]?.rule,
    ).toBe(`(${rule}) && ${requestCondition("path", "/hooks/*")}`);
  });

  it("adds a route for an IP range", () => {
    expect(
      withExemption("ip", "203.0.113.0/24").http.routers[`${EXEMPT_ROUTER_PREFIX}http-shop_web-0-0`]?.rule,
    ).toBe(`(${rule}) && ClientIP(\`203.0.113.0/24\`)`);
  });

  it("adds none for an address where the panel's proxy passes visitors on: it sees no address of theirs", () => {
    const passedOn = {
      http: { routers: { "relayed-site": { rule, service: "shop_web", entryPoints: ["relayed"] } } },
    };
    const exemptions = [
      { kind: "ip" as const, value: "127.0.0.1" },
      { kind: "path" as const, value: "/healthz" },
    ];
    const { http } = protect(passedOn, { ...on, exemptions });

    const added = Object.entries(http.routers).filter(([name]) => name.startsWith(EXEMPT_ROUTER_PREFIX));
    expect(added.map(([, router]) => router.rule)).toEqual([`(${rule}) && Path(\`/healthz\`)`]);
  });

  it("adds a route for a method on its path, without the method override headers", () => {
    expect(
      withExemption("method", "POST", "/webform/*").http.routers[`${EXEMPT_ROUTER_PREFIX}https-shop_web-0-0`],
    ).toMatchObject({
      rule: `(${rule}) && ${requestCondition("method", "POST", "/webform/*")}`,
      middlewares: [NOINDEX_MIDDLEWARE, NO_METHOD_OVERRIDE_MIDDLEWARE, "opsifier-error-bad-gateway"],
    });
  });

  it.each([
    ["a method it does not know", "post", "/webform/*"],
    ["a method on no path", "POST", undefined],
    ["a method on the whole site", "POST", "/*"],
  ])("adds no route for %s", (_case, value, path) => {
    expect(
      Object.keys(withExemption("method", value, path).http.routers).filter((name) =>
        name.startsWith(EXEMPT_ROUTER_PREFIX),
      ),
    ).toEqual([]);
  });

  it("stays above a wildcard's priority by one, not by the length of its rule", () => {
    const { http } = protect(
      { http: { routers: { w: { rule: "HostRegexp(`^x$`)", priority: 5, service: "s" } } } },
      { ...on, exemptions: [{ kind: "path", value: "/ok" }] },
    );

    expect(http.routers[`${EXEMPT_ROUTER_PREFIX}w-0`]?.priority).toBe(6);
  });

  it("ignores an entry that is not valid, leaving the route protected", () => {
    const { http } = withExemption("path", "/`) || Host(`evil");

    expect(Object.keys(http.routers).filter((name) => name.startsWith(EXEMPT_ROUTER_PREFIX))).toEqual([]);
  });
});

describe("a service's own exceptions behind the gate", () => {
  const AUTH = "opsifier-auth-shop_web";
  const CLIENT_HASH = `$2b$10$${"s".repeat(53)}`;
  const CLIENT = `client:${CLIENT_HASH}`;
  const TWIN = "opsifier-except-https-shop_web-0";
  const POST_WEBFORM = requestCondition("method", "POST", "/webform/*") ?? "";
  const UNDER_API = requestCondition("path", "/api/*") ?? "";
  const TOKEN = "d".repeat(64);
  const remembering: ProtectionPlan = {
    ...on,
    remember: { address: "http://opsifier:3000/api/proxy-pages/gate", tokensFor: () => [TOKEN] },
  };

  /** A service's routing file as the panel writes it: its own users, and requests they don't apply to. */
  const service = (options: { exceptions?: string[]; frontDomain?: boolean } = {}) => {
    const middlewares = compileMiddlewares({
      qualifiedName: "shop_web",
      basicAuth: [{ id: "u", username: "client", passwordHash: CLIENT_HASH }],
    });
    const compiled = compileDomains({
      qualifiedName: "shop_web",
      domains: [{ host: HOST, path: "/", port: 80, https: true, skipBasicAuth: options.frontDomain }],
      stopped: false,
      middlewares,
      exceptions: options.exceptions ?? [POST_WEBFORM],
    });
    return {
      http: {
        routers: compiled.routers,
        services: compiled.services,
        middlewares: { ...middlewares.definitions, ...compiled.middlewares },
      },
    };
  };
  const passTwins = (routers: Record<string, unknown>) =>
    Object.keys(routers).filter(
      (name) => name.startsWith(PASS_ROUTER_PREFIX) || name.startsWith(PASS_BASIC_ROUTER_PREFIX),
    );

  it("lets the service's users past the gate where an exception spares them, and takes their password off there", () => {
    const { http } = protect(service());
    const routeGate = `${GATE_MIDDLEWARE}-https-shop_web-0`;
    const twinGate = `${GATE_MIDDLEWARE}-${TWIN}`;

    expect(http.routers["https-shop_web-0"]?.middlewares).toEqual([
      NOINDEX_MIDDLEWARE,
      routeGate,
      "opsifier-error-bad-gateway",
      AUTH,
    ]);
    expect(http.middlewares?.[routeGate]).toMatchObject({
      basicAuth: { users: ["alice:$2y$10$hash", CLIENT], removeHeader: false },
    });
    expect(http.routers[TWIN]?.middlewares).toEqual([
      NOINDEX_MIDDLEWARE,
      twinGate,
      NO_METHOD_OVERRIDE_MIDDLEWARE,
      "opsifier-error-bad-gateway",
    ]);
    expect(http.middlewares?.[twinGate]).toMatchObject({
      basicAuth: { users: ["alice:$2y$10$hash", CLIENT], removeHeader: true },
    });
  });

  it("strips back to what the panel wrote, and protecting twice changes nothing", () => {
    const once = protect(service());

    expect(protect(once)).toEqual(once);
    expect(stripProtection(once)).toEqual(service());
  });

  it("asks for no password at all where both an exception and an exemption let a request through", () => {
    const { http } = protect(service(), {
      ...on,
      exemptions: [{ kind: "method", value: "POST", path: "/webform/*" }],
    });

    expect(http.routers[`${EXEMPT_ROUTER_PREFIX}${TWIN}-0`]).toMatchObject({
      rule: `((${rule}) && (${POST_WEBFORM})) && ${POST_WEBFORM}`,
      priority: rule.length + 2,
      middlewares: [NOINDEX_MIDDLEWARE, NO_METHOD_OVERRIDE_MIDDLEWARE, "opsifier-error-bad-gateway"],
    });
    // The exemption alone still leaves the service's own password, one step lower.
    expect(http.routers[`${EXEMPT_ROUTER_PREFIX}https-shop_web-0-0`]).toMatchObject({
      priority: rule.length + 1,
      middlewares: [NOINDEX_MIDDLEWARE, NO_METHOD_OVERRIDE_MIDDLEWARE, "opsifier-error-bad-gateway", AUTH],
    });
  });

  it("on a domain an exception names, accepts the service's users at the gate and still remembers browsers", () => {
    const { http } = protect(service({ frontDomain: true, exceptions: [] }), remembering);
    const gate = `${GATE_MIDDLEWARE}-https-shop_web-0`;

    expect(http.routers["https-shop_web-0"]?.middlewares).toEqual([
      NOINDEX_MIDDLEWARE,
      gate,
      "opsifier-error-bad-gateway",
    ]);
    expect(http.middlewares?.[gate]).toMatchObject({
      basicAuth: { users: ["alice:$2y$10$hash", CLIENT], removeHeader: true },
    });
    expect(http.routers[`${PASS_ROUTER_PREFIX}https-shop_web-0`]?.middlewares).toEqual([
      NOINDEX_MIDDLEWARE,
      "opsifier-error-bad-gateway",
    ]);
    expect(http.routers[`${PASS_BASIC_ROUTER_PREFIX}https-shop_web-0`]?.middlewares).toEqual([
      NOINDEX_MIDDLEWARE,
      GATE_STRIP_MIDDLEWARE,
      "opsifier-error-bad-gateway",
    ]);
  });

  it("gives an exception's twin no cookie twin, its rule naming no one host for certain", () => {
    const { http } = protect(service(), remembering);

    expect(passTwins(http.routers)).toEqual([]);
    expect(soleHost(http.routers[TWIN]?.rule ?? "")).toBeNull();
  });

  it("counts a twin on its route's domain in the audit, and open once its gate is gone", () => {
    const base = { file: BASE_FILE, config: protectBaseConfig({ http: { routers: {} } }, on) };
    const config = protect(service({ exceptions: [POST_WEBFORM, UNDER_API] }), {
      ...on,
      exemptions: [{ kind: "method", value: "OPTIONS", path: "/api/*" }],
    });

    expect(auditRoutingFiles([base, { file: "shop__web.yaml", config }], true).domains).toEqual([
      { host: HOST, path: "/", wildcard: false, file: "shop__web.yaml", protected: true },
    ]);

    const twin = config.http.routers[TWIN];
    if (twin !== undefined) {
      twin.middlewares = [NOINDEX_MIDDLEWARE, "opsifier-error-bad-gateway"];
    }
    expect(auditRoutingFiles([base, { file: "shop__web.yaml", config }], true).domains).toEqual([
      { host: HOST, path: "/", wildcard: false, file: "shop__web.yaml", protected: false },
    ]);
  });

  it("counts a route named like a twin on its own domain when its rule is not its route's", () => {
    const base = { file: BASE_FILE, config: protectBaseConfig({ http: { routers: {} } }, on) };
    const config = protect(service({ exceptions: [UNDER_API] }), on);
    config.http.routers[TWIN] = {
      ...config.http.routers[TWIN],
      rule: "Host(`other.example.test`) && PathPrefix(`/`)",
      middlewares: [NOINDEX_MIDDLEWARE, "opsifier-error-bad-gateway"],
    } as (typeof config.http.routers)[string];

    expect(auditRoutingFiles([base, { file: "shop__web.yaml", config }], true).domains).toContainEqual({
      host: "other.example.test",
      path: "/",
      wildcard: false,
      file: "shop__web.yaml",
      protected: false,
    });
  });
});

describe("a site passed on to its node, which asks for its own users there", () => {
  const CLIENT = `client:$2b$10$${"s".repeat(53)}`;
  const ROUTE = "https-shop_web-0";
  const GATE = `${GATE_MIDDLEWARE}-${ROUTE}`;
  const TOKEN = "d".repeat(64);
  const remembering: ProtectionPlan = {
    ...on,
    remember: { address: "http://opsifier:3000/api/proxy-pages/gate", tokensFor: () => [TOKEN] },
  };
  const passedOn = () => {
    const { http } = appConfig();
    const asked = { basicAuth: { users: [CLIENT] } };
    const middlewares = Object.fromEntries(
      Object.keys(http.routers).map((name) => [`${ASKED_THERE_PREFIX}${name}`, asked]),
    );
    return { http: { ...http, middlewares } };
  };

  it("lets those in and nobody else, with their password still on for the node", () => {
    const { http } = protect(passedOn(), remembering);

    expect(http.routers[ROUTE]?.middlewares).toEqual([
      NOINDEX_MIDDLEWARE,
      GATE,
      "opsifier-error-bad-gateway",
    ]);
    expect(http.middlewares?.[GATE]).toEqual({ basicAuth: { users: [CLIENT], removeHeader: false } });
    // The cookie stands in for the server's password, which is not the one asked for here.
    expect(Object.keys(http.routers).filter((name) => name.startsWith(PASS_ROUTER_PREFIX))).toEqual([]);
    expect(Object.keys(http.routers).filter((name) => name.startsWith(PASS_BASIC_ROUTER_PREFIX))).toEqual([]);
  });

  it("does so before anybody was given the server's password", () => {
    const { http } = protect(passedOn(), { ...on, users: [] });

    expect(http.middlewares?.[GATE]).toEqual({ basicAuth: { users: [CLIENT], removeHeader: false } });
  });

  it("asks for the server's password on its other routes", () => {
    const config = passedOn();
    delete config.http.middlewares[`${ASKED_THERE_PREFIX}${ROUTE}`];

    expect(protect(config, remembering).http.routers[ROUTE]?.middlewares).toEqual([
      NOINDEX_MIDDLEWARE,
      GATE_CHECK_MIDDLEWARE,
      GATE_STRIP_MIDDLEWARE,
      "opsifier-error-bad-gateway",
    ]);
  });

  it("still leaves the node's password to a request that an exemption lets past this server's gate", () => {
    const { http } = protect(passedOn(), { ...on, exemptions: [{ kind: "path", value: "/hook" }] });

    expect(http.routers[`${EXEMPT_ROUTER_PREFIX}${ROUTE}-0`]?.middlewares).toEqual([
      NOINDEX_MIDDLEWARE,
      "opsifier-error-bad-gateway",
    ]);
  });

  it("strips back to what the panel wrote, changes nothing twice, and nothing at all in production", () => {
    const once = protect(passedOn());

    expect(protect(once)).toEqual(once);
    expect(stripProtection(once)).toEqual(passedOn());
    expect(protect(once, production)).toEqual(passedOn());
  });

  it("is protected in the audit, and open once its gate is gone", () => {
    const base = { file: BASE_FILE, config: protectBaseConfig({ http: { routers: {} } }, on) };
    const config = protect(passedOn());
    const audited = () => auditRoutingFiles([base, { file: "shop__web.yaml", config }], true).domains;
    expect(audited()).toMatchObject([{ host: HOST, protected: true }]);

    const route = config.http.routers[ROUTE];
    if (route !== undefined) {
      route.middlewares = [NOINDEX_MIDDLEWARE, "opsifier-error-bad-gateway"];
    }
    expect(audited()).toMatchObject([{ host: HOST, protected: false }]);
  });
});

describe("protecting the panel's own routes", () => {
  const base = () => parse(renderBaseConfig({ panelHost: "panel.example.test" }));

  it("adds the header and robots.txt but never the gate", () => {
    const { http } = protectBaseConfig(base(), on) as Routed;

    expect(http.routers["opsifier-panel"]?.middlewares).toEqual([NOINDEX_MIDDLEWARE]);
    expect(http.routers["opsifier-panel-http"]?.middlewares).toEqual([
      NOINDEX_MIDDLEWARE,
      "opsifier-redirect-https",
    ]);
    expect(http.routers[`${ROBOTS_ROUTER_PREFIX}opsifier-panel`]).toMatchObject({
      rule: "Host(`panel.example.test`) && Path(`/robots.txt`)",
      priority: 1_000_000,
    });
  });

  it("answers robots.txt on unknown hosts below every real route", () => {
    const { http } = protectBaseConfig(base(), on) as Routed;
    const anyHost = http.routers[`${ROBOTS_ROUTER_PREFIX}opsifier-not-found-https`];

    expect(anyHost?.rule).toBe("HostRegexp(`.+`) && Path(`/robots.txt`)");
    expect(anyHost?.priority).toBe(2);
    expect(http.routers["opsifier-not-found-https"]?.middlewares?.[0]).toBe(NOINDEX_MIDDLEWARE);
  });

  it("defines the shared middlewares once, in the base file, with the header and the page", () => {
    const { http } = protectBaseConfig(base(), on) as Routed;

    expect(http.middlewares?.[NOINDEX_MIDDLEWARE]).toEqual({
      headers: { customResponseHeaders: { "X-Robots-Tag": ROBOTS_TAG } },
    });
    expect(http.middlewares?.["opsifier-protect-robots-path"]).toEqual({
      replacePath: { path: ROBOTS_TXT_PATH },
    });
  });

  it("protects every panel hostname of a rule with several", () => {
    const input = parse(renderBaseConfig({ panelHost: "a.example.test", panelHosts: ["b.example.test"] }));
    const { http } = protectBaseConfig(input, on) as Routed;

    expect(http.routers[`${ROBOTS_ROUTER_PREFIX}opsifier-panel`]?.rule).toBe(
      "(Host(`a.example.test`) || Host(`b.example.test`)) && Path(`/robots.txt`)",
    );
  });

  it("is untouched on production", () => {
    expect(protectBaseConfig(base(), production)).toEqual(base());
  });

  it("goes through the base handling when the file is the base file", () => {
    const viaFile = protectRoutingFile(BASE_FILE, base(), on) as Routed;

    expect(viaFile.http.routers["opsifier-panel"]?.middlewares).toEqual([NOINDEX_MIDDLEWARE]);
  });
});

describe("the audit, which reads back what the proxy was given", () => {
  const baseFile = (plan: ProtectionPlan = on) => ({
    file: BASE_FILE,
    config: protectBaseConfig(parse(renderBaseConfig()), plan),
  });
  const serviceFile = (config: unknown, file = "shop__web.yaml") => ({ file, config });

  it("counts a domain once and calls it protected only if all its routes are", () => {
    const audit = auditRoutingFiles([baseFile(), serviceFile(protect(appConfig()))], true);

    expect(audit.domains).toEqual([
      { host: HOST, path: "/", wildcard: false, file: "shop__web.yaml", protected: true },
    ]);
    expect(audit.panelProtected).toBe(true);
    expect(audit.unreadable).toEqual([]);
  });

  it("reports a domain with one bare route as not protected", () => {
    const config = protect(appConfig());
    const routers = config.http.routers;
    if (routers["https-shop_web-0"] !== undefined) {
      delete routers["https-shop_web-0"].middlewares;
    }

    expect(auditRoutingFiles([baseFile(), serviceFile(config)], true).domains[0]?.protected).toBe(false);
  });

  it("says a route whose gate definition is missing is not protected", () => {
    const audit = auditRoutingFiles([serviceFile(protect(appConfig()))], true);

    expect(audit.domains[0]?.protected).toBe(false);
  });

  it("recognises a wildcard domain", () => {
    const config = protect({
      http: {
        routers: {
          w: { rule: "HostRegexp(`^[a-z0-9-]+\\.example\\.test$`) && PathPrefix(`/`)", service: "s" },
        },
      },
    });

    expect(auditRoutingFiles([baseFile(), serviceFile(config)], true).domains[0]).toMatchObject({
      host: "example.test",
      wildcard: true,
      protected: true,
    });
  });

  it("reads a route's own path back from a rule with a segment boundary", () => {
    const config = protect({
      http: {
        routers: {
          r: { rule: `Host(\`${HOST}\`) && (Path(\`/api\`) || PathPrefix(\`/api/\`))`, service: "s" },
        },
      },
    });

    expect(auditRoutingFiles([baseFile(), serviceFile(config)], true).domains[0]).toMatchObject({
      host: HOST,
      path: "/api",
      protected: true,
    });
  });

  it("still reads a rule written before paths had a boundary", () => {
    const config = {
      http: { routers: { r: { rule: `Host(\`${HOST}\`) && PathPrefix(\`/api\`)`, service: "s" } } },
    };

    expect(auditRoutingFiles([baseFile(), serviceFile(config)], false).domains[0]?.path).toBe("/api");
  });

  it("says when the panel's routes are missing the header, and lists an unreadable file", () => {
    const audit = auditRoutingFiles(
      [
        { file: BASE_FILE, config: parse(renderBaseConfig()) },
        { file: "bad.yaml", config: null },
      ],
      true,
    );

    expect(audit.panelProtected).toBe(false);
    expect(audit.unreadable).toEqual(["bad.yaml"]);
  });

  it("has nothing to say about the panel on production", () => {
    expect(auditRoutingFiles([baseFile(production)], false).panelProtected).toBe(true);
  });
});
