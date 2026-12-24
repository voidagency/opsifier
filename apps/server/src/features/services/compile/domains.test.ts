import { describe, expect, it } from "vitest";
import {
  BAD_GATEWAY_MIDDLEWARE,
  InvalidProxyInputError,
  PANEL_SERVICE,
  STOPPED_MIDDLEWARE,
} from "../../../core/proxy";
import { type CompiledDomains, compileDomains, type DomainInput, internalUrl } from "./domains";
import { compileMiddlewares, REDIRECT_HTTPS_MIDDLEWARE } from "./middlewares";

const plain = (overrides: Partial<DomainInput> = {}): DomainInput => ({
  host: "whoami.example.test",
  path: "/",
  port: 80,
  https: false,
  ...overrides,
});

const compile = (
  domains: DomainInput[],
  options: { stopped?: boolean; middlewares?: ReturnType<typeof compileMiddlewares> } = {},
): CompiledDomains =>
  compileDomains({
    qualifiedName: "shop_web",
    domains,
    stopped: options.stopped ?? false,
    middlewares: options.middlewares ?? compileMiddlewares({ qualifiedName: "shop_web" }),
  });

describe("a domain that sends its visitors on to another hostname", () => {
  const old = { host: "old.example.test", https: true, redirectTo: "new.example.test" };
  const follow = (compiled: CompiledDomains, url: string): string => {
    const { redirectRegex: rule } = compiled.middlewares["opsifier-send-on-shop_web-0"] as {
      redirectRegex: { regex: string; replacement: string; permanent: boolean };
    };
    expect(rule.permanent).toBe(false);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: how Go names a group of the pattern
    return url.replace(new RegExp(rule.regex), rule.replacement.replace("${1}", "$1"));
  };

  it("keeps the path and the query", () => {
    const compiled = compile([plain(old)]);

    expect(follow(compiled, "https://old.example.test/")).toBe("https://new.example.test/");
    expect(follow(compiled, "https://old.example.test:443/a/b?c=https://x/&d=$1")).toBe(
      "https://new.example.test/a/b?c=https://x/&d=$1",
    );
    // What looks like another host in the path stays a path.
    expect(follow(compiled, "https://old.example.test//evil.test/")).toBe(
      "https://new.example.test//evil.test/",
    );
  });

  it("does so first, before any password, and only then what its route does anyway", () => {
    const middlewares = compileMiddlewares({
      qualifiedName: "shop_web",
      basicAuth: [{ id: "u1", username: "alice", passwordHash: `$2y$10$${"a".repeat(53)}` }],
    });
    const { routers } = compile([plain(old), plain({ host: "new.example.test", https: true })], {
      middlewares,
    });

    const rest = [BAD_GATEWAY_MIDDLEWARE, middlewares.auth];
    expect(routers["http-shop_web-0"]?.middlewares).toEqual([
      REDIRECT_HTTPS_MIDDLEWARE,
      "opsifier-send-on-shop_web-0",
      ...rest,
    ]);
    expect(routers["https-shop_web-0"]?.middlewares).toEqual(["opsifier-send-on-shop_web-0", ...rest]);
    expect(routers["https-shop_web-0"]?.tls).toBeDefined();
    expect(routers["https-shop_web-1"]?.middlewares).toEqual(rest);
  });

  it("goes over HTTP only to a hostname of the service that has no HTTPS", () => {
    const bare = compile([plain(old), plain({ host: "new.example.test", https: false })]);
    expect(follow(bare, "https://old.example.test/a")).toBe("http://new.example.test/a");
    // The wildcard of that name is another address.
    const wildcard = compile([plain(old), plain({ host: "new.example.test", https: false, wildcard: true })]);
    expect(follow(wildcard, "https://old.example.test/a")).toBe("https://new.example.test/a");
  });

  it("is refused a hostname that could be anything else in the file", () => {
    expect(() => compile([plain({ ...old, redirectTo: "new.example.test/$1" })])).toThrow(
      InvalidProxyInputError,
    );
  });
});

describe("WRK-19 domains", () => {
  it("gains only the http router when HTTPS is off", () => {
    const compiled = compile([plain({ host: "first.example.test", https: true }), plain()]);

    expect(Object.keys(compiled.routers)).toEqual(["http-shop_web-0", "https-shop_web-0", "http-shop_web-1"]);
    expect(compiled.routers["http-shop_web-1"]?.entryPoints).toEqual(["web"]);
  });

  it("does not redirect an HTTP-only domain, and redirects an HTTPS one", () => {
    const compiled = compile([plain(), plain({ host: "secure.example.test", https: true })]);

    expect(compiled.routers["http-shop_web-0"]?.middlewares).toEqual([BAD_GATEWAY_MIDDLEWARE]);
    expect(compiled.routers["http-shop_web-1"]?.middlewares).toEqual([
      REDIRECT_HTTPS_MIDDLEWARE,
      BAD_GATEWAY_MIDDLEWARE,
    ]);
  });

  it("writes the path into the rule on a segment boundary and leaves it on the request", () => {
    const compiled = compile([plain({ path: "/api" })]);

    // Neither half matches /apix: one is the exact path, the other needs the slash after it.
    expect(compiled.routers["http-shop_web-0"]?.rule).toBe(
      "Host(`whoami.example.test`) && (Path(`/api`) || PathPrefix(`/api/`))",
    );
    // No path-stripping middleware: the backend sees /api/hello.
    expect(compiled.middlewares).toEqual({});
    expect(compiled.routers["http-shop_web-0"]?.middlewares).toEqual([BAD_GATEWAY_MIDDLEWARE]);
  });

  it("keeps a single prefix for the root, which has no boundary to respect", () => {
    expect(compile([plain()]).routers["http-shop_web-0"]?.rule).toBe(
      "Host(`whoami.example.test`) && PathPrefix(`/`)",
    );
  });

  it("gives a stored trailing slash the same boundary as the path without one", () => {
    expect(compile([plain({ path: "/api/" })]).routers["http-shop_web-0"]?.rule).toBe(
      "Host(`whoami.example.test`) && (Path(`/api`) || PathPrefix(`/api/`))",
    );
  });

  it("still ranks a nested path above the one it sits under", () => {
    const [outer, inner] = [
      compile([plain({ path: "/api" })]).routers["http-shop_web-0"]?.rule ?? "",
      compile([plain({ path: "/api/v2" })]).routers["http-shop_web-0"]?.rule ?? "",
    ];
    expect(inner.length).toBeGreaterThan(outer.length);
  });

  it("removes a domain's routers when the domain is gone", () => {
    expect(compile([]).routers).toEqual({});
    expect(compile([]).services).toEqual({});
  });

  it("puts the destination port and protocol in the upstream, and the internal URL matches it", () => {
    const compiled = compile([plain({ port: 8080, destinationProtocol: "https" })]);

    expect(compiled.services["shop_web-0"]?.loadBalancer.servers).toEqual([
      { url: "https://shop_web:8080/" },
    ]);
    expect(internalUrl("shop_web", 8080, "https", "/")).toBe("https://shop_web:8080/");
  });

  it("checks an HTTPS upstream's certificate against the public name, and never skips the check", () => {
    const compiled = compile([plain({ port: 8443, destinationProtocol: "https" })]);

    expect(compiled.services["shop_web-0"]?.loadBalancer.serversTransport).toBe("opsifier-tls-shop_web-0");
    expect(compiled.transports).toEqual({
      "opsifier-tls-shop_web-0": { serverName: "whoami.example.test" },
    });
    expect(JSON.stringify(compiled)).not.toContain("insecureSkipVerify");
  });

  it("uses the name and the certificates a domain says to trust", () => {
    const upstreamCa = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----";
    const compiled = compile([
      plain({ destinationProtocol: "https", upstreamServerName: "backend.internal", upstreamCa }),
    ]);

    expect(compiled.transports["opsifier-tls-shop_web-0"]).toEqual({
      serverName: "backend.internal",
      rootCAs: [upstreamCa],
    });
  });

  it("has no public name to fall back on for a wildcard, and leaves the default check", () => {
    const compiled = compile([plain({ destinationProtocol: "https", wildcard: true })]);

    expect(compiled.transports).toEqual({});
    expect(compiled.services["shop_web-0"]?.loadBalancer.serversTransport).toBeUndefined();
  });

  it("leaves plain HTTP upstreams on the default transport", () => {
    expect(compile([plain()]).services["shop_web-0"]?.loadBalancer.serversTransport).toBeUndefined();
  });

  it("makes the destination path real, by prefixing it for the backend", () => {
    const compiled = compile([plain({ path: "/api", destinationPath: "/internal" })]);

    expect(compiled.middlewares["opsifier-prefix-shop_web-0"]).toEqual({
      addPrefix: { prefix: "/internal" },
    });
    expect(compiled.routers["http-shop_web-0"]?.middlewares?.at(-1)).toBe("opsifier-prefix-shop_web-0");
    expect(compiled.services["shop_web-0"]?.loadBalancer.servers).toEqual([
      { url: "http://shop_web:80/internal" },
    ]);
  });

  it("adds nothing for the default destination path", () => {
    expect(compile([plain({ destinationPath: "/" })]).middlewares).toEqual({});
  });

  it("strips the path when asked, closest to the backend", () => {
    const compiled = compile([plain({ path: "/api", stripPath: true })]);

    expect(compiled.middlewares).toEqual({
      "opsifier-strip-shop_web-0": { stripPrefix: { prefixes: ["/api"] } },
    });
    expect(compiled.routers["http-shop_web-0"]?.middlewares).toEqual([
      BAD_GATEWAY_MIDDLEWARE,
      "opsifier-strip-shop_web-0",
    ]);
  });

  it("takes the path off before adding the destination path, or the backend would get both", () => {
    const compiled = compile([plain({ path: "/api", stripPath: true, destinationPath: "/internal" })]);

    expect(compiled.routers["http-shop_web-0"]?.middlewares?.slice(-2)).toEqual([
      "opsifier-strip-shop_web-0",
      "opsifier-prefix-shop_web-0",
    ]);
  });

  it("has nothing to strip from the root", () => {
    expect(compile([plain({ stripPath: true })]).middlewares).toEqual({});
  });
});

describe("WRK-20 HTTPS, SSL options and middlewares", () => {
  it("uses the default resolver when none is named", () => {
    const compiled = compile([plain({ https: true, certificateResolver: null })]);

    expect(compiled.routers["https-shop_web-0"]?.tls).toEqual({
      certResolver: "letsencrypt",
      domains: [{ main: "whoami.example.test" }],
    });
  });

  it("uses a named resolver", () => {
    const compiled = compile([plain({ https: true, certificateResolver: "cloudflare" })]);
    expect(compiled.routers["https-shop_web-0"]?.tls?.certResolver).toBe("cloudflare");
  });

  it("issues a wildcard certificate and matches every direct subdomain", () => {
    const compiled = compile([plain({ https: true, wildcard: true, certificateResolver: "cloudflare" })]);

    expect(compiled.routers["https-shop_web-0"]?.rule).toBe(
      "HostRegexp(`^[a-z0-9-]+\\.whoami\\.example\\.test$`) && PathPrefix(`/`)",
    );
    expect(compiled.routers["https-shop_web-0"]?.tls?.domains).toEqual([{ main: "*.whoami.example.test" }]);
  });

  it("ranks a wildcard below any exact host, with an explicit low priority", () => {
    const compiled = compile([
      plain({ wildcard: true, certificateResolver: "cloudflare" }),
      plain({ wildcard: true, certificateResolver: "cloudflare", path: "/api" }),
    ]);
    const first = compiled.routers["http-shop_web-0"]?.priority ?? 0;
    const second = compiled.routers["http-shop_web-1"]?.priority ?? 0;

    expect(first).toBeLessThan(30);
    expect(first).toBeGreaterThan(1);
    expect(second).toBeGreaterThan(first);
  });

  it("ranks a deeper wildcard path first however long the paths get", () => {
    const outer = `/${"a".repeat(40)}`;
    const compiled = compile([
      plain({ wildcard: true, certificateResolver: "cloudflare", path: outer }),
      plain({ wildcard: true, certificateResolver: "cloudflare", path: `${outer}/b` }),
    ]);
    const first = compiled.routers["http-shop_web-0"]?.priority ?? 0;
    const second = compiled.routers["http-shop_web-1"]?.priority ?? 0;

    expect(second).toBeGreaterThan(first);
    expect(second).toBeLessThan(30);
  });

  it("leaves an exact host on Traefik's default priority", () => {
    expect(compile([plain()]).routers["http-shop_web-0"]?.priority).toBeUndefined();
  });

  it("attaches the middlewares named on a domain, in order, after the error pages", () => {
    const compiled = compile([plain({ middlewares: ["rate-limit", "compress@file"] })]);

    expect(compiled.routers["http-shop_web-0"]?.middlewares).toEqual([
      BAD_GATEWAY_MIDDLEWARE,
      "rate-limit",
      "compress@file",
    ]);
  });
});

describe("the bad gateway page", () => {
  it("is on every router, so a closed port shows the panel's page", () => {
    const compiled = compile([plain({ port: 9999, https: true })]);

    expect(compiled.routers["http-shop_web-0"]?.middlewares).toContain(BAD_GATEWAY_MIDDLEWARE);
    expect(compiled.routers["https-shop_web-0"]?.middlewares).toContain(BAD_GATEWAY_MIDDLEWARE);
  });
});

describe("a stopped service", () => {
  it("keeps its routers, has no servers, and shows the panel's stopped page", () => {
    const compiled = compile([plain({ https: true })], { stopped: true });

    expect(compiled.services["shop_web-0"]?.loadBalancer.servers).toEqual([]);
    expect(compiled.routers["https-shop_web-0"]?.middlewares).toContain(STOPPED_MIDDLEWARE);
    expect(compiled.routers["http-shop_web-0"]?.middlewares).toContain(STOPPED_MIDDLEWARE);
  });

  it("does not attach the stopped page to a running service", () => {
    const compiled = compile([plain()]);
    expect(compiled.routers["http-shop_web-0"]?.middlewares).not.toContain(STOPPED_MIDDLEWARE);
  });
});

describe("maintenance on the routers", () => {
  const middlewares = compileMiddlewares({
    qualifiedName: "shop_web",
    project: "shop",
    service: "web",
    maintenance: { enabled: true },
  });

  it("switches every router to the panel and keeps the redirect on HTTP", () => {
    const compiled = compile([plain({ https: true, destinationPath: "/internal" })], { middlewares });

    for (const router of Object.values(compiled.routers)) {
      expect(router.service).toBe(PANEL_SERVICE);
      expect(router.middlewares?.at(-1)).toBe("opsifier-maintenance-shop_web");
      expect(router.middlewares).not.toContain("opsifier-prefix-shop_web-0");
    }
    expect(
      compile([plain({ path: "/api", stripPath: true })], { middlewares }).routers["http-shop_web-0"]
        ?.middlewares,
    ).not.toContain("opsifier-strip-shop_web-0");
    expect(compiled.routers["http-shop_web-0"]?.middlewares?.[0]).toBe(REDIRECT_HTTPS_MIDDLEWARE);
  });

  it("leaves the page to the panel even while the service is stopped", () => {
    const compiled = compile([plain()], { stopped: true, middlewares });

    expect(compiled.routers["http-shop_web-0"]?.service).toBe(PANEL_SERVICE);
    expect(compiled.routers["http-shop_web-0"]?.middlewares).not.toContain(STOPPED_MIDDLEWARE);
  });
});

describe("what the compiler refuses, whoever saved it", () => {
  const rejected = (overrides: Partial<DomainInput>) => () => compile([plain(overrides)]);

  it.each([
    ["evil`) || Host(`x"],
    ["a b.example.test"],
    ["UPPER.example.test"],
    ["trailing.example.test."],
    ["-leading.example.test"],
    ["example"],
    ["1.2.3.4"],
    [""],
    ["exa_mple.test"],
    ["*.example.test"],
    ["x".repeat(254)],
  ])("the host %j", (host) => {
    expect(rejected({ host })).toThrow(InvalidProxyInputError);
  });

  it.each([
    ["/no`tick"],
    ["noslash"],
    [""],
    ["/two//slashes"],
    ["/dot/../segment"],
    ["/spaces in path"],
    ["/%zz"],
    ['/quote"inside'],
    ["/line\nbreak"],
  ])("the path %j", (path) => {
    expect(rejected({ path })).toThrow(InvalidProxyInputError);
  });

  it.each([[0], [65536], [1.5], [-1]])("the port %j", (port) => {
    expect(rejected({ port })).toThrow(InvalidProxyInputError);
  });

  it.each([["bad resolver"], ["back`tick"], ["a/b"]])("the resolver %j", (certificateResolver) => {
    expect(rejected({ certificateResolver })).toThrow(InvalidProxyInputError);
  });

  it.each([["bad name"], ["back`tick"], [""], ["a b@file"]])("the middleware %j", (name) => {
    expect(rejected({ middlewares: [name] })).toThrow(InvalidProxyInputError);
  });

  it("the destination path", () => {
    expect(rejected({ destinationPath: "nope" })).toThrow(InvalidProxyInputError);
  });

  it("keeps every other service out of it: one bad domain only stops its own compile", () => {
    // Each service compiles to its own file, so this is all one domain can ever affect.
    expect(rejected({ host: "x y" })).toThrow(InvalidProxyInputError);
    expect(() => compile([plain()])).not.toThrow();
  });
});
