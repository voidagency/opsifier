import { registryPatternCovers } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { REQUEST_TIMEOUT_MS } from "../../../../core/config";
import { globMatches, mayDo } from "../../../registry/simulated-zot";
import { REGISTRY_DATA_PATH, REGISTRY_VOLUME, storedRegistry } from "../../../registry/spec";
import { type AppServiceSpec, appServiceSpec } from "../../spec";
import { type CompileDomain, compileService } from "../index";
import { auditRoutingFiles, NOINDEX_MIDDLEWARE, protectServiceConfig } from "../protection";
import { compileRegistryPolicies, type OpenedImages } from "./access";
import {
  CONFIG_FILE,
  compileRegistrySettings,
  isRegistryRoute,
  isRegistryRule,
  PASSWORDS_FILE,
  REGISTRY_IMAGE,
  REGISTRY_PANEL_USER,
  REGISTRY_PATHS,
  REGISTRY_START_MARK,
  registryRule,
  START_SETTINGS_LABEL,
} from "./index";

const HASH = "$2b$04$abcdefghijklmnopqrstuuJwq6Yl5Y8mEo6eYb2b3Zp9cQ1r2s3t4";

const access = (
  name: string,
  images: string[],
  level: OpenedImages["level"] = "pull",
): OpenedImages & { passwordHash: string } => ({ name, images, level, passwordHash: HASH });

const settingsOf = (...accesses: Array<ReturnType<typeof access>>) =>
  compileRegistrySettings({ panelPasswordHash: HASH, accesses });

const configOf = (...accesses: Array<ReturnType<typeof access>>) =>
  JSON.parse(settingsOf(...accesses).config);

describe("the rights a registry is given", () => {
  /** What the accesses say, without a word about how Zot goes about it. */
  const expected = (accesses: readonly OpenedImages[], user: string, action: string, image: string) =>
    accesses.some(
      ({ name, images, level }) =>
        name === user &&
        (action === "read" || (action !== "delete" && level === "push")) &&
        images.some((pattern) => registryPatternCovers(pattern, image)),
    );

  const cases: Array<{ about: string; accesses: ReturnType<typeof access>[]; images: string[] }> = [
    {
      about: "a whole name and nothing around it",
      accesses: [access("web", ["team/site"])],
      images: ["team/site", "team/site2", "team/sit", "team", "team/site/admin", "other/site"],
    },
    {
      about: "the start of a name, whatever comes after it, a / included",
      accesses: [access("team", ["team/*"], "push")],
      images: ["team/site", "team/site/admin", "team/a/b/c/d", "teams/site", "team"],
    },
    {
      about: "the start of a name that stops in the middle of a word",
      accesses: [access("client", ["team/site_*"])],
      images: ["team/site_a", "team/site_a/b", "team/site", "team/sites", "team/site-a"],
    },
    {
      about: "everything",
      accesses: [access("ci", ["*"], "push"), access("web", ["team/site"])],
      images: ["a", "team/site", "team/site/admin", "x/y/z"],
    },
    {
      about: "a short whole name beside a wider access",
      accesses: [access("all", ["client/*"]), access("one", ["client/a"], "push")],
      images: ["client/a", "client/b", "client/aa", "client/a/b"],
    },
    {
      about: "a one-letter name beside an access to everything",
      accesses: [access("all", ["*"]), access("one", ["a"], "push")],
      images: ["a", "b", "aa", "a/a"],
    },
    {
      about: "starts one character apart",
      accesses: [access("wide", ["ab*"]), access("narrow", ["abc*"], "push"), access("wider", ["a*"])],
      images: ["a", "ab", "abc", "abcd", "abd", "abc/d", "ab/c", "a/bc", "b"],
    },
    {
      about: "whole names inside starts inside starts",
      accesses: [
        access("one", ["team/web/app"], "push"),
        access("web", ["team/web*"]),
        access("team", ["team/*"], "push"),
        access("all", ["*"]),
      ],
      images: ["team/web/app", "team/web", "team/web2", "team/web/app/x", "team/api", "x"],
    },
    {
      about: "several images on one access, and one of them twice over",
      accesses: [access("mixed", ["base/php", "base/*", "team/site"], "push"), access("web", ["base/php"])],
      images: ["base/php", "base/node", "team/site", "team/other"],
    },
  ];

  it.each(cases)("open $about", ({ accesses, images }) => {
    const config = configOf(...accesses);
    for (const { name } of accesses) {
      for (const image of images) {
        for (const action of ["read", "create", "update", "delete"]) {
          expect(`${name} ${action} ${image}: ${mayDo(config, name, action, image)}`).toBe(
            `${name} ${action} ${image}: ${expected(accesses, name, action, image)}`,
          );
        }
      }
    }
  });

  it("let a mirror read what is under one start, with an access that can't send anything", () => {
    const config = configOf(access("builder", ["space/*"]));
    expect(mayDo(config, "builder", "read", "space/image")).toBe(true);
    expect(mayDo(config, "builder", "read", "space/deeper/image")).toBe(true);
    for (const action of ["create", "update", "delete"]) {
      expect(mayDo(config, "builder", action, "space/image")).toBe(false);
    }
    expect(mayDo(config, "builder", "read", "library/image")).toBe(false);
  });

  it("open nothing to anyone else, and everything to the panel alone", () => {
    const config = configOf(access("web", ["team/*"], "push"));
    expect(mayDo(config, "", "read", "team/site")).toBe(false);
    expect(mayDo(config, "someone", "read", "team/site")).toBe(false);
    for (const action of ["read", "create", "update", "delete"]) {
      expect(mayDo(config, REGISTRY_PANEL_USER, action, "anything/at/all")).toBe(true);
    }
    expect(JSON.stringify(config)).not.toMatch(/anonymous|defaultPolicy/);
  });

  it("stay the same whatever order the accesses come in", () => {
    const some = [access("a", ["x*", "x/y"]), access("b", ["*"], "push"), access("c", ["x/y"])];
    const keys = (accesses: OpenedImages[]) => Object.keys(compileRegistryPolicies(accesses)).sort();
    expect(keys([...some].reverse())).toEqual(keys(some));
  });

  it("read brackets and stars the way the patterns are written with", () => {
    expect(globMatches("client/[aaaa]", "client/a")).toBe(true);
    expect(globMatches("client/[aaaa]", "client/aaaa")).toBe(false);
    expect(globMatches("team*", "team/site")).toBe(false);
    expect(globMatches("team*/**", "teams/site/x")).toBe(true);
  });
});

describe("the settings of a registry", () => {
  it("take what Docker sends as it is, keep every tag, and leave its own pages off", () => {
    const config = configOf();
    expect(config.http.compat).toEqual(["docker2s2"]);
    expect(config.storage).toMatchObject({ rootDirectory: "/var/lib/registry", dedupe: true, gc: true });
    expect(config.storage.retention.policies).toEqual([
      {
        repositories: ["**"],
        deleteReferrers: false,
        deleteUntagged: false,
        keepTags: [{ patterns: [".*"] }],
      },
    ]);
    expect(config.extensions).toEqual({ search: { enable: true }, ui: { enable: false } });
    expect(config.http.auth.htpasswd.path).toBe(`/etc/zot/${PASSWORDS_FILE}`);
  });

  it("leave a large layer the time it takes on a slow line, both ways", () => {
    const { readTimeout, writeTimeout } = configOf().http;
    expect(readTimeout).toBe(`${REQUEST_TIMEOUT_MS / 1000}s`);
    // Counted from the start of the request too, so an upload that takes its whole hour still gets an answer.
    expect(writeTimeout).toBe("12h");
  });

  it("name an account to ask with that changes with everything else, and can only look", () => {
    const before = settingsOf(access("web", ["team/site"]));
    const after = settingsOf(access("web", ["team/site"], "push"));
    expect(settingsOf(access("web", ["team/site"]))).toEqual(before);
    expect(after.check.user).not.toBe(before.check.user);

    const { config, passwords, check } = before;
    expect(passwords.split("\n").map((line) => line.split(":")[0])).toEqual([
      REGISTRY_PANEL_USER,
      check.user,
      "web",
      "",
    ]);
    expect(mayDo(JSON.parse(config), check.user, "read", check.image)).toBe(true);
    expect(mayDo(JSON.parse(config), check.user, "read", "team/site")).toBe(false);
    expect(mayDo(JSON.parse(config), check.user, "create", check.image)).toBe(false);
    // The files before the change let that account in nowhere, which is how it tells which are in use.
    expect(before.passwords).not.toContain(after.check.user);
  });

  it("tell a new password from the one before", () => {
    const renewed = { ...access("web", ["team/site"]), passwordHash: HASH.replace("J", "K") };
    expect(settingsOf(renewed).check.user).not.toBe(settingsOf(access("web", ["team/site"])).check.user);
  });
});

describe("the settings of a copy", () => {
  const source = {
    url: "https://registry.example.com",
    user: "opsifier-copy-1",
    password: "readable-by-zot-alone",
    passwordHash: HASH,
  };
  const copyOf = (from: typeof source) =>
    compileRegistrySettings({ panelPasswordHash: HASH, accesses: [], source: from });

  it("say where its original is, and to ask it for a version only when told to", () => {
    const { config, passwords, source: credentials } = copyOf(source);
    const { sync } = JSON.parse(config).extensions;
    // With a "pollInterval", it would go through everything there by itself, which counts as downloads.
    expect(sync).toEqual({
      enable: true,
      credentialsFile: "/etc/zot/source.json",
      registries: [{ urls: [source.url], maxRetries: 3, retryDelay: "2s", onDemand: true, tlsVerify: true }],
    });
    expect(JSON.parse(credentials ?? "")).toEqual({
      "registry.example.com": { username: source.user, password: source.password },
    });
    expect(config + passwords).not.toContain(source.password);

    expect(settingsOf().source).toBeNull();
    expect(configOf().extensions).not.toHaveProperty("sync");
  });

  it("go without encryption between two on one server, by the name it has there", () => {
    const { config, source: credentials } = copyOf({ ...source, url: "http://shop-images:5000" });
    expect(JSON.parse(config).extensions.sync.registries).toEqual([
      { urls: ["http://shop-images:5000"], maxRetries: 3, retryDelay: "2s", onDemand: true },
    ]);
    expect(Object.keys(JSON.parse(credentials ?? ""))).toEqual(["shop-images:5000"]);
  });

  it("show another password in the one file that Zot watches", () => {
    const changed = copyOf({ ...source, password: "another-one", passwordHash: `${HASH.slice(0, -1)}5` });
    expect(changed.config).not.toBe(copyOf(source).config);
    expect(changed.check.user).not.toBe(copyOf(source).check.user);
    expect(copyOf(source)).toEqual(copyOf({ ...source }));
  });
});

describe("the public route of a registry", () => {
  const allowed = new RegExp(REGISTRY_PATHS);

  it.each([
    "/v2/",
    "/v2/_catalog",
    "/v2/site/tags/list",
    "/v2/team/site/tags/list",
    "/v2/team/site/manifests/1.2.0",
    "/v2/team/site/manifests/sha256:0123456789abcdef",
    "/v2/team/site/blobs/sha256:0123456789abcdef",
    "/v2/team/site/blobs/uploads/",
    "/v2/team/site/blobs/uploads/5f0c0b3e-6b1b-4f3e-9f57-7a3d0e6d0c11",
    "/v2/team/site/referrers/sha256:0123456789abcdef",
    "/v2/a/b/c/d/manifests/latest",
  ])("lets %s through", (path) => {
    expect(allowed.test(path)).toBe(true);
  });

  it.each([
    "/",
    "/v2",
    "/v2/_zot/ext/mgmt",
    "/v2/_zot/ext/search",
    "/v2/_zot/ext/userprefs",
    "/v2/_zot/manifests/latest",
    "/v2/_catalog/../_zot/ext/mgmt",
    "/v2/team/../_zot/ext/search",
    "/v2/team/site/../../_zot/tags/list",
    "/v2/Team/site/tags/list",
    "/v2//tags/list",
    "/v2/team/site",
    "/v2/team/site/anything",
    "/v2/team/site/tags/list/more",
    "/metrics",
    "/livez",
    "/auth/apikey",
    "/zot/auth/login",
  ])("keeps %s out", (path) => {
    expect(allowed.test(path)).toBe(false);
  });

  it("is told from any other rule that looks like it", () => {
    const rule = registryRule("registry.example.com");
    expect(isRegistryRule(rule)).toBe(true);
    for (const other of [
      `${rule} || PathPrefix(\`/\`)`,
      rule.replace("&&", "||"),
      "Host(`registry.example.com`) && PathPrefix(`/v2/`)",
      rule.replace("registry.example.com", "a`) || Host(`b"),
      "",
    ]) {
      expect(isRegistryRule(other)).toBe(false);
    }
  });
});

describe("a registry as a service", () => {
  const domain: CompileDomain = {
    host: "registry.example.com",
    path: "/",
    port: 5000,
    https: true,
    primary: true,
  };
  const registry = storedRegistry.parse({ sealedPanelPassword: "sealed", panelPasswordHash: HASH });
  const storedAccess = {
    id: "1",
    name: "web",
    images: ["team/*"],
    level: "push" as const,
    passwordHash: HASH,
    createdAt: "2026-05-01T08:00:00.000Z",
    createdBy: null,
    passwordSince: "2026-05-01T08:00:00.000Z",
    expiresAt: null,
  };

  const compile = (overrides: Partial<AppServiceSpec> = {}) =>
    compileService({
      project: { name: "tools" },
      service: {
        name: "images",
        spec: {
          ...appServiceSpec.parse({}),
          source: { type: "image", image: REGISTRY_IMAGE, username: null, sealedPassword: null },
          mounts: [{ type: "volume", name: REGISTRY_VOLUME, mountPath: REGISTRY_DATA_PATH }],
          registry,
          ...overrides,
        },
      },
      env: { project: "", service: "" },
      domains: [domain],
      dataDir: "/var/lib/opsifier",
      forceUpdate: 0,
    });

  it("runs one image and no other, whatever becomes of its tag", () => {
    expect(REGISTRY_IMAGE).toMatch(/^ghcr\.io\/project-zot\/zot:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  });

  it("carries a print of what it reads when it starts, which no access has a part in", () => {
    const printOf = (compiled: ReturnType<typeof compile>) =>
      compiled.swarmSpec?.TaskTemplate.ContainerSpec.Labels;
    expect(printOf(compile())).toEqual({ [START_SETTINGS_LABEL]: REGISTRY_START_MARK });
    const opened = { ...registry, accesses: [storedAccess] };
    expect(printOf(compile({ registry: opened }))).toEqual(printOf(compile()));
    expect(REGISTRY_START_MARK).toMatch(/^[0-9a-f]{16}$/);
  });

  it("runs Zot with its settings beside its images, and nothing published", () => {
    const { swarmSpec, files, volumes } = compile();
    expect(swarmSpec?.Labels).toMatchObject({ "opsifier.type": "registry" });
    expect(swarmSpec?.TaskTemplate.ContainerSpec).toMatchObject({
      Image: REGISTRY_IMAGE,
      Mounts: [
        { Type: "volume", Target: "/var/lib/registry" },
        {
          Type: "bind",
          Source: "/var/lib/opsifier/projects/tools/images/files/registry",
          Target: "/etc/zot",
          ReadOnly: true,
        },
      ],
    });
    expect(swarmSpec?.EndpointSpec?.Ports ?? []).toEqual([]);
    // They change while it runs, so they are nothing a deployment brings.
    expect(files).toEqual([]);
    expect(volumes).toHaveLength(1);
    expect(CONFIG_FILE).toBe("config.json");
  });

  it("answers what Docker asks and never with a page of the panel's", () => {
    const { proxyConfig } = compile();
    const routers = proxyConfig?.http.routers ?? {};
    expect(Object.values(routers).map(({ rule }) => rule)).toEqual([
      registryRule("registry.example.com"),
      registryRule("registry.example.com"),
    ]);
    for (const [name, { middlewares = [] }] of Object.entries(routers)) {
      expect(isRegistryRoute(`${name}@file`)).toBe(true);
      expect(middlewares).toEqual(name.startsWith("http-") ? ["opsifier-redirect-https"] : []);
    }
    for (const { middlewares = [] } of Object.values(
      compile({ stopped: true }).proxyConfig?.http.routers ?? {},
    )) {
      expect(middlewares.filter((name) => /stopped|bad-gateway/.test(name))).toEqual([]);
    }
  });

  it("asks for its own accesses on a protected server, and not for the server's password", () => {
    const { proxyConfig } = compile();
    if (proxyConfig === null) {
      throw new Error("Expected a route");
    }
    const plan = { enabled: true, users: ["alice:$2y$10$hash"], exemptions: [] };
    const guarded = protectServiceConfig(proxyConfig, plan);
    const routers = guarded.http?.routers ?? {};
    const own = Object.values(routers).filter(({ rule }) => isRegistryRule(rule));
    // Search engines are still told to stay away, which Docker doesn't mind.
    expect(own.map(({ middlewares }) => middlewares)).toEqual([
      [NOINDEX_MIDDLEWARE, "opsifier-redirect-https"],
      [NOINDEX_MIDDLEWARE],
    ]);
    const { domains } = auditRoutingFiles([{ file: "tools__images.yaml", config: guarded }], true);
    expect(domains).toEqual([
      {
        host: "registry.example.com",
        path: "/",
        wildcard: false,
        file: "tools__images.yaml",
        protected: true,
        registry: true,
      },
    ]);
  });

  it("is told apart by its exact route: one that lets more through is asked for the server's password", () => {
    const { proxyConfig } = compile();
    const wider = JSON.parse(JSON.stringify(proxyConfig).replaceAll("(?:_catalog|", "(?:_catalog|_zot/.*|"));
    const plan = { enabled: true, users: ["alice:$2y$10$hash"], exemptions: [] };
    const guarded = protectServiceConfig(wider, plan);
    const router = guarded.http?.routers?.["https-tools_images-0-registry"];
    expect(router?.middlewares?.length).toBeGreaterThan(1);
    expect(
      auditRoutingFiles([{ file: "tools__images.yaml", config: wider }], true).domains[0]?.protected,
    ).toBe(false);
  });
});
