import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  assertHostname,
  BACKEND_TLS_TRANSPORT,
  BAD_GATEWAY_MIDDLEWARE,
  BASE_FILE,
  CUSTOM_FILE,
  InvalidProxyInputError,
  PANEL_ROUTER_PRIORITY,
  ProxyFiles,
  renderBaseConfig,
  STOPPED_MIDDLEWARE,
  serviceFileName,
} from "./index";

let directory: string;
let dynamicDir: string;
let files: ProxyFiles;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "opsifier-proxy-"));
  dynamicDir = join(directory, "traefik", "dynamic");
  files = new ProxyFiles(dynamicDir, { apply: (_file, config) => config as object });
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const asJson = (value: unknown) => JSON.parse(JSON.stringify(value));
const read = (name: string) => parse(readFileSync(join(dynamicDir, name), "utf8"));

describe("the base configuration", () => {
  it("always has the shared middlewares and the catch-all routes, even before a panel host is set", () => {
    const config = parse(renderBaseConfig());

    expect(Object.keys(config.http.middlewares)).toEqual(
      expect.arrayContaining([
        "opsifier-redirect-https",
        "opsifier-compress",
        BAD_GATEWAY_MIDDLEWARE,
        STOPPED_MIDDLEWARE,
      ]),
    );
    expect(Object.keys(config.http.routers).sort()).toEqual([
      "opsifier-not-found-http",
      "opsifier-not-found-https",
    ]);
    expect(config.http.services["opsifier-panel"].loadBalancer.servers).toEqual([
      { url: "http://opsifier:3000" },
    ]);
  });

  it("answers an unknown host below every real route, redirecting HTTP and showing the panel's page on HTTPS", () => {
    const config = parse(renderBaseConfig());

    expect(config.http.routers["opsifier-not-found-http"]).toEqual({
      rule: "HostRegexp(`.+`)",
      priority: 1,
      entryPoints: ["web"],
      middlewares: ["opsifier-redirect-https"],
      service: "opsifier-panel",
    });
    expect(config.http.routers["opsifier-not-found-https"]).toEqual({
      rule: "HostRegexp(`.+`)",
      priority: 1,
      entryPoints: ["websecure"],
      middlewares: ["opsifier-error-not-found"],
      service: "opsifier-panel",
      tls: {},
    });
    expect(config.http.middlewares["opsifier-error-not-found"]).toEqual({
      replacePath: { path: "/api/proxy-pages/not-found" },
    });
  });

  it("sends 502 and 503 from a backend to the panel's own pages", () => {
    const { middlewares } = parse(renderBaseConfig()).http;

    expect(middlewares[BAD_GATEWAY_MIDDLEWARE]).toEqual({
      errors: { status: ["502"], service: "opsifier-panel", query: "/api/proxy-pages/bad-gateway" },
    });
    expect(middlewares[STOPPED_MIDDLEWARE]).toEqual({
      errors: { status: ["503"], service: "opsifier-panel", query: "/api/proxy-pages/stopped" },
    });
  });

  it("defines a transport for backends speaking HTTPS on the private network", () => {
    const config = parse(renderBaseConfig());
    expect(config.http.serversTransports[BACKEND_TLS_TRANSPORT]).toEqual({ insecureSkipVerify: true });
  });

  it("reaches the panel where it is told to", () => {
    const config = parse(renderBaseConfig({ panelUpstream: "http://host.docker.internal:3202" }));
    expect(config.http.services["opsifier-panel"].loadBalancer.servers).toEqual([
      { url: "http://host.docker.internal:3202" },
    ]);
  });

  it("ranks the panel's own routers above any service's route on the same name", () => {
    const config = parse(
      renderBaseConfig({
        panelHost: "panel.example.com",
        wildcardCertificateHosts: ["panel.abc.opsifier.dev"],
      }),
    );

    for (const name of [
      "opsifier-panel",
      "opsifier-panel-http",
      "opsifier-panel-address",
      "opsifier-panel-address-http",
    ]) {
      expect(config.http.routers[name]?.priority, name).toBe(PANEL_ROUTER_PRIORITY);
    }
    // Below the routes that answer robots.txt on every host.
    expect(PANEL_ROUTER_PRIORITY).toBeLessThan(1_000_000);
  });

  it("routes the panel's host to the panel over HTTPS, and redirects HTTP", () => {
    const config = parse(renderBaseConfig({ panelHost: "panel.example.com" }));

    expect(config.http.routers["opsifier-panel"]).toMatchObject({
      rule: "Host(`panel.example.com`)",
      entryPoints: ["websecure"],
      service: "opsifier-panel",
      tls: { certResolver: "letsencrypt" },
    });
    expect(config.http.routers["opsifier-panel-http"]).toMatchObject({
      entryPoints: ["web"],
      middlewares: ["opsifier-redirect-https"],
    });
    expect(config.http.services["opsifier-panel"].loadBalancer.servers).toEqual([
      { url: "http://opsifier:3000" },
    ]);
  });

  it("asks for a certificate for each of the panel's names, so that one of them can be brought", () => {
    const config = parse(
      renderBaseConfig({
        panelHosts: ["panel.example.com", "panel.203.0.113.10.sslip.io"],
        wildcardCertificateHosts: ["panel.abc.opsifier.dev"],
      }),
    );

    expect(config.http.routers["opsifier-panel"].tls).toEqual({
      certResolver: "letsencrypt",
      domains: [{ main: "panel.example.com" }, { main: "panel.203.0.113.10.sslip.io" }],
    });
  });

  it.each([
    "evil`) || Host(`x",
    "a b.com",
    "-bad.example.com",
    "x",
    "1.2.3.4",
    "exa_mple.com",
    "UPPER.example.com",
    "",
  ])("refuses the hostname %j, which would otherwise reach a Traefik rule", (host) => {
    expect(() => renderBaseConfig({ panelHost: host })).toThrow(InvalidProxyInputError);
  });

  it("accepts ordinary hostnames", () => {
    for (const host of ["example.com", "panel.example.co.uk", "a-b.c-d.example", "xn--bcher-kva.example"]) {
      expect(() => assertHostname(host)).not.toThrow();
    }
  });

  it("refuses a bad upstream", () => {
    expect(() => renderBaseConfig({ panelUpstream: "not a url" })).toThrow(InvalidProxyInputError);
    expect(() => renderBaseConfig({ panelUpstream: "http://x/path" })).toThrow(InvalidProxyInputError);
  });
});

describe("the atomic writer", () => {
  it("creates the directory and writes _base.yaml", async () => {
    await files.writeBase({ panelHost: "panel.example.com" });
    expect(read(BASE_FILE).http.routers["opsifier-panel"].rule).toContain("panel.example.com");
  });

  it("writes one file per service with the documented name", async () => {
    const config = { http: { routers: { r: { rule: "Host(`a.example.test`)", service: "s" } } } };
    await files.writeService("shop", "web", config);
    expect(serviceFileName("shop", "web")).toBe("shop__web.yaml");
    expect(read("shop__web.yaml")).toEqual(config);
  });

  it.each([
    ["no routers at all", { http: {} }],
    ["empty sections", { http: { routers: {}, services: {} } }],
    [
      "middlewares and nothing to attach them to",
      { http: { routers: {}, middlewares: { m: { compress: {} } } } },
    ],
  ])(
    "writes no file for a service with %s, since Traefik would refuse the directory",
    async (_name, config) => {
      await files.writeService("shop", "web", { http: { routers: { r: { rule: "x", service: "s" } } } });

      await files.writeService("shop", "web", config);

      expect(readdirSync(dynamicDir)).toEqual([]);
    },
  );

  it("leaves no temporary files behind, and none Traefik would load", async () => {
    await files.writeService("shop", "web", { a: 1 });
    await files.writeBase();
    expect(readdirSync(dynamicDir).sort()).toEqual([BASE_FILE, "shop__web.yaml"].sort());
  });

  describe("when nothing in it changes", () => {
    const inode = (name: string) => statSync(join(dynamicDir, name)).ino;
    const routes = { http: { routers: { r: { rule: "x", service: "s" } } } };

    it("leaves the file of a service where it is, which the proxy could miss while it is replaced", async () => {
      await files.writeService("shop", "web", routes);
      const before = inode("shop__web.yaml");

      await files.writeService("shop", "web", structuredClone(routes));

      expect(inode("shop__web.yaml")).toBe(before);
      await files.writeService("shop", "web", { http: { routers: { r: { rule: "y", service: "s" } } } });
      expect(read("shop__web.yaml").http.routers.r.rule).toBe("y");
    });

    it("leaves the panel's own files too", async () => {
      await files.writeBase();
      await files.writeOwnFile("_relays.yaml", routes);
      const before = [inode(BASE_FILE), inode("_relays.yaml")];

      await files.writeBase();
      await files.writeOwnFile("_relays.yaml", structuredClone(routes));

      expect([inode(BASE_FILE), inode("_relays.yaml")]).toEqual(before);
    });

    it("writes what the owner typed again, since it can name files of theirs that did change", async () => {
      await files.writeOwnFile("_custom.yaml", "tls: {}\n");
      const before = inode("_custom.yaml");

      await files.writeOwnFile("_custom.yaml", "tls: {}\n");

      expect(inode("_custom.yaml")).not.toBe(before);
    });
  });

  describe("a text that the proxy's own reader would take for something else", () => {
    const text = [
      "2026-12-24",
      "2026-12-24T23:08:18.397Z",
      "2026-1-2 3:04:05",
      "0777",
      "1_000",
      "0b11",
      "yes",
      "off",
    ];
    const config = {
      http: { middlewares: { m: { headers: { customResponseHeaders: { ...text } } } }, routers: { r: {} } },
    };
    /** Traefik reads YAML 1.1, where a bare date is a date, and refuses its whole directory over one. */
    const asTraefikReads = (name: string) =>
      parse(readFileSync(join(dynamicDir, name), "utf8"), { version: "1.1" });

    it("stays a text, whether the panel or a person wrote it", async () => {
      await files.writeService("shop", "web", config);
      await files.writeOwnFile("_own.yaml", config);
      await files.writeOwnFile(
        "_custom.yaml",
        'http:\n  middlewares:\n    m: { headers: { x: "2026-12-24" } }\n',
      );

      expect(asTraefikReads("shop__web.yaml")).toEqual(asJson(config));
      expect(asTraefikReads("_own.yaml")).toEqual(asJson(config));
      expect(asTraefikReads("_custom.yaml").http.middlewares.m.headers.x).toBe("2026-12-24");
    });

    it("is put right at start in a file from before", async () => {
      mkdirSync(dynamicDir, { recursive: true });
      const file = join(dynamicDir, "_ask-again.yaml");
      writeFileSync(file, "http:\n  middlewares:\n    m:\n      x: 2026-12-24T23:08:18.397Z\n");
      expect(asTraefikReads("_ask-again.yaml").http.middlewares.m.x).toBeInstanceOf(Date);

      expect(await files.reconcile((_file, before) => before as object)).toEqual([]);

      expect(asTraefikReads("_ask-again.yaml").http.middlewares.m.x).toBe("2026-12-24T23:08:18.397Z");
    });
  });

  describe("a text that Go's template engine would run", () => {
    /** Traefik runs that engine on each file, then reads what comes of it. */
    const secret = 'https://example.test/{{"SECRET"|env}}';
    const config = {
      http: {
        middlewares: {
          "to {{ there": {
            redirectRegex: { regex: "^.*$", replacement: secret, notes: `${"far ".repeat(40)}{{{{ x }}` },
          },
        },
        routers: { r: { rule: "a: \"{{\" '{{' \\{{", lines: "one\n{{two\n" } },
      },
    };
    const textOf = (name: string) => readFileSync(join(dynamicDir, name), "utf8");

    it("stays the text it is, and nothing there is left to run", async () => {
      await files.writeService("shop", "web", config);
      await files.writeOwnFile("_own.yaml", config);
      await files.rewriteAll(() => ({
        render: (_file, before) => ({ ...(before as object), added: "{{" }),
        commit: () => undefined,
        revert: () => undefined,
        protecting: false,
      }));

      for (const name of ["shop__web.yaml", "_own.yaml"]) {
        expect(textOf(name)).not.toContain("{{");
        expect(read(name)).toEqual({ ...config, added: "{{" });
      }
    });

    it("is put right at start in a file from before", async () => {
      mkdirSync(dynamicDir, { recursive: true });
      writeFileSync(join(dynamicDir, "shop__web.yaml"), `http:\n  m:\n    replacement: '${secret}'\n`);

      expect(await files.reconcile((_file, before) => before as object)).toEqual([]);

      expect(textOf("shop__web.yaml")).not.toContain("{{");
      expect(read("shop__web.yaml")).toEqual({ http: { m: { replacement: secret } } });
    });

    it("still runs in what an administrator writes for the proxy itself", async () => {
      await files.writeOwnFile(CUSTOM_FILE, `http:\n  m:\n    replacement: '${secret}'\n`);
      await files.reconcile((_file, before) => before as object);

      expect(textOf(CUSTOM_FILE)).toContain(secret);
    });
  });

  it("does not make the file world-writable", async () => {
    await files.writeService("shop", "web", { a: 1 });
    expect(statSync(join(dynamicDir, "shop__web.yaml")).mode & 0o022).toBe(0);
  });

  it("applies concurrent writes to one file in order", async () => {
    await Promise.all(
      Array.from({ length: 20 }, (_, index) => files.writeService("shop", "web", { generation: index })),
    );
    expect(read("shop__web.yaml")).toEqual({ generation: 19 });
    expect(readdirSync(dynamicDir)).toEqual(["shop__web.yaml"]);
  });

  it("removes a service file, and tolerates one already gone", async () => {
    await files.writeService("shop", "web", { a: 1 });
    await files.removeService("shop", "web");
    await files.removeService("shop", "web");
    expect(readdirSync(dynamicDir)).toEqual([]);
  });

  it("cleans up and keeps what was there when the rename fails", async () => {
    // A directory at the target path makes the final rename fail.
    mkdirSync(join(dynamicDir, "broken__svc.yaml"), { recursive: true });

    await expect(files.writeService("broken", "svc", { a: 1 })).rejects.toThrow();
    expect(readdirSync(dynamicDir)).toEqual(["broken__svc.yaml"]);
    expect(statSync(join(dynamicDir, "broken__svc.yaml")).isDirectory()).toBe(true);
  });

  it("rejects an unsafe name without touching the disk", async () => {
    await files.writeService("shop", "web", { generation: 1 });
    await expect(files.writeService("../shop", "web", { generation: 2 })).rejects.toThrow(
      InvalidProxyInputError,
    );
    expect(read("shop__web.yaml")).toEqual({ generation: 1 });
  });

  it("does not let one failed write block the next", async () => {
    mkdirSync(join(dynamicDir, "shop__web.yaml"), { recursive: true });
    await expect(files.writeService("shop", "web", { a: 1 })).rejects.toThrow();
    rmSync(join(dynamicDir, "shop__web.yaml"), { recursive: true });
    await files.writeService("shop", "web", { generation: 2 });
    expect(read("shop__web.yaml")).toEqual({ generation: 2 });
  });
});

describe("service file names", () => {
  it.each([
    ["../etc", "web"],
    ["shop", "../../secret"],
    ["shop/x", "web"],
    ["", "web"],
    ["UPPER", "web"],
  ])("refuses the unsafe pair %j, %j", (project, service) => {
    expect(() => serviceFileName(project, service)).toThrow();
  });

  it("refuses names that would make two services collide on one file", () => {
    expect(() => serviceFileName("a__b", "c")).toThrow(InvalidProxyInputError);
    expect(() => serviceFileName("a", "b__c")).toThrow(InvalidProxyInputError);
  });
});
