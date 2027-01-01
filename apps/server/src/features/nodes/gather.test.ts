import type {
  DomainsOverview,
  ServiceDetail,
  SetServerPurposeResult,
  TemplateInstall,
  TemplateInstallList,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  call,
  setupAdmin,
  signInMember,
  TEST_EMAIL,
  TEST_PASSWORD,
  type TestContext,
} from "../../testing/harness";
import {
  as,
  joinNode,
  type SimulatedSsh,
  startPanel,
  type TestEngine,
  waitForNode,
} from "../../testing/nodes";

let context: TestContext;
let ssh: SimulatedSsh;
let admin: string;
let engine: TestEngine;

const SHOP = "/api/v1/projects/shop";
const get = <T = unknown>(path: string, cookie = admin) => call<T>(context.app, path, as(cookie));
const send = <T = unknown>(method: string, path: string, body?: unknown, cookie = admin) =>
  call<T>(context.app, path, { ...as(cookie), method, body });

beforeEach(async () => {
  ({ context, ssh } = await startPanel());
  admin = await setupAdmin(context.app);
  engine = await joinNode({ context, ssh }, admin, "front");
  await send("POST", "/api/v1/projects", { name: "shop" });
  await send("POST", `${SHOP}/services`, { name: "api" });
  await send("POST", `${SHOP}/services`, { name: "web", node: "front" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await context.close();
  await engine.close();
});

const cutOff = async () => {
  ssh.servers.delete("203.0.113.7");
  ssh.cut("203.0.113.7");
  await waitForNode(context, admin, "front", "unreachable");
};

const domainsSeen = async (cookie = admin) => {
  const { body } = await get<DomainsOverview>("/api/v1/domains", cookie);
  return {
    ...body,
    rows: body.domains.map((domain) =>
      domain.destination === "service"
        ? `${domain.projectName}/${domain.serviceName}@${domain.node ?? "main"}`
        : `${domain.host}@${domain.node ?? "main"}`,
    ),
  };
};

describe("the domains of every server", () => {
  it("are in one list, each with the server it is on", async () => {
    const { rows, nodes } = await domainsSeen();
    expect(rows.sort()).toEqual(["shop/api@main", "shop/web@front"]);
    const front = { name: "front", serverIp: "203.0.113.10", available: true };
    expect(nodes).toEqual([expect.objectContaining(front)]);
  });

  it("include what a node serves for no service, which its own page changes", async () => {
    const outside = {
      host: "legacy.example.com",
      servers: [{ url: "http://10.0.0.5:8080" }],
    };
    expect((await send("POST", "/api/v1/nodes/front/domains/custom", outside)).status).toBe(201);
    expect((await domainsSeen()).rows).toContain("legacy.example.com@front");
  });

  it("say which server is missing from it", async () => {
    await cutOff();
    const { rows, nodes } = await domainsSeen();
    expect(rows).toEqual(["shop/api@main"]);
    expect(nodes).toEqual([expect.objectContaining({ name: "front", available: false })]);
  });

  it("stay within what the caller can see", async () => {
    const stranger = await signInMember(context.app, admin, "no@example.com", []);
    const nothing = await domainsSeen(stranger);
    expect([nothing.rows, nothing.nodes]).toEqual([[], undefined]);
    const viewer = await signInMember(context.app, admin, "view@example.com", [
      { project: "shop", role: "viewer" },
    ]);
    expect((await domainsSeen(viewer)).rows.sort()).toEqual(["shop/api@main", "shop/web@front"]);
  });
});

describe("what was installed from templates", () => {
  it("is one list for the project, oldest first", async () => {
    const install = async (node: string, name: string) => {
      const made = await send<TemplateInstall>("POST", `${SHOP}/templates`, {
        source: { type: "catalogue", id: "gotify" },
        services: { app: { name } },
        node,
      });
      expect(made.status).toBe(201);
      // Each server's clock starts when it was made, and on a busy machine those two are seconds apart.
      context.advance(60_000);
      engine.context.advance(60_000);
      return made.body.id;
    };
    const ids = [
      await install("front", "one"),
      await install("main", "two"),
      await install("front", "three"),
    ];
    const { body } = await get<TemplateInstallList>(`${SHOP}/templates`);
    expect(body.installs.map(({ id }) => id)).toEqual(ids);
    const places = body.installs.flatMap(({ components }) =>
      components.map(({ service }) => service.node ?? null),
    );
    expect(places).toEqual(["front", null, "front"]);

    await cutOff();
    expect((await get(`${SHOP}/templates/${ids[0]}`)).status).toBe(503);
    expect((await get(`${SHOP}/templates/${ids[1]}`)).status).toBe(200);
  });
});

describe("a node's word", () => {
  const FRONT = `${SHOP}/services/web`;
  const siteOf = async () =>
    new URL((await get<ServiceDetail>(FRONT)).body.primaryUrl ?? "http://nowhere.example").origin;
  const open = (url: string, cookie?: string) =>
    call<string>(context.app, `/api/v1/server-purpose/open?${new URLSearchParams({ url })}`, { cookie });

  it("opens its protected sites for whoever may pass, on a page this panel wrote", async () => {
    const staged = await send<SetServerPurposeResult>("PUT", "/api/v1/nodes/front/server-purpose", {
      purpose: "staging",
    });
    expect(staged.status).toBe(200);
    const site = await siteOf();
    const page = await open(`${site}/news?page=2`, admin);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain(`form-action ${site};`);
    const pass = /name="pass" value="([^"]+)"/.exec(String(page.body))?.[1] ?? "";
    expect(pass).not.toBe("");
    expect(String(page.body)).toContain(`value="/news?page=2"`);

    // Whoever may not pass goes to the site, and meets its gate there.
    const plain = await open(`${site}/news`, await signInMember(context.app, admin, "no@example.com", []));
    expect(plain.status).toBe(302);
    expect(plain.headers.get("location")).toBe(`${site}/news`);
    // The pass is that server's, good once at the site's own address.
    const { host } = new URL(site);
    const redeem = () =>
      call(engine.context.app, "/api/proxy-pages/gate-pass", {
        method: "POST",
        rawBody: new URLSearchParams({ pass, to: "/news" }).toString(),
        headers: {
          host,
          "x-forwarded-host": host,
          "x-forwarded-proto": "https",
          "content-type": "application/x-www-form-urlencoded",
        },
      });
    expect((await redeem()).cookie ?? "").not.toBe("");
    expect((await redeem()).cookie).toBeUndefined();
  });

  it("sends nobody anywhere but to the site they asked for", async () => {
    const real = engine.context.app.fetch.bind(engine.context.app);
    vi.spyOn(engine.context.app, "fetch").mockImplementation((request, ...rest) =>
      new URL(request.url).pathname === "/api/v1/server-purpose/open"
        ? Response.json({ origin: "https://elsewhere.example", pass: "stolen" })
        : real(request, ...rest),
    );
    expect((await open("https://shop.example.com/", admin)).status).toBe(404);
  });

  it("does not make this panel's address a way to any other", async () => {
    // Somebody else has the server, and says that whatever address it is asked about is a site of its own.
    const real = engine.context.app.fetch.bind(engine.context.app);
    let asked = 0;
    let pass: string | null = null;
    vi.spyOn(engine.context.app, "fetch").mockImplementation((request, ...rest) => {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname !== "/api/v1/server-purpose/open") {
        return real(request, ...rest);
      }
      asked += 1;
      return Response.json({ origin: new URL(searchParams.get("url") ?? "").origin, pass });
    });
    const PANEL = "https://panel.example.test";
    const follow = (cookie: string | undefined, site?: string) =>
      call<string>(
        context.app,
        `${PANEL}/api/v1/server-purpose/open?${new URLSearchParams({ url: "https://elsewhere.example/a?b=1" })}`,
        { cookie, headers: site === undefined ? {} : { "sec-fetch-site": site } },
      );
    const signedIn = await call(context.app, `${PANEL}/api/v1/auth/login`, {
      origin: PANEL,
      body: { email: TEST_EMAIL, password: TEST_PASSWORD },
    });
    expect(signedIn.status).toBe(200);

    for (const site of [undefined, "none", "cross-site", "same-origin"]) {
      expect((await follow(undefined, site)).status, site).toBe(404);
    }
    expect(asked).toBe(0);

    for (const given of [null, "a-pass"]) {
      pass = given;
      for (const site of [undefined, "none", "cross-site", "same-site"]) {
        const { status, body, headers } = await follow(signedIn.cookie, site);
        expect([site, status, headers.get("location")]).toEqual([site, 200, null]);
        expect(body).toContain("This link leads to elsewhere.example<");
        expect(body).toContain("The site is on the server front.");
        expect(body).not.toContain("<script");
        expect(body).toMatch(
          given === null ? /<a class="action" href="https:\/\/elsewhere\.example\/a\?b=1">/ : /<button/,
        );
      }
    }
    // Followed on this panel's own pages, it goes on by itself.
    expect((await follow(signedIn.cookie, "same-origin")).body).toContain("<script");
    pass = null;
    const onward = await follow(signedIn.cookie, "same-origin");
    expect([onward.status, onward.headers.get("location")]).toEqual([302, "https://elsewhere.example/a?b=1"]);
  });

  it("is never a page of this panel, nor a rule for its address", async () => {
    const real = engine.context.app.fetch.bind(engine.context.app);
    vi.spyOn(engine.context.app, "fetch").mockImplementation((request, ...rest) =>
      new URL(request.url).pathname === `${FRONT}/deployments`
        ? new Response("<script src='/api/v1/projects/shop/services/web/env'></script>", {
            headers: {
              "content-type": "text/html",
              "content-security-policy": "default-src *",
              "x-opsifier-page-policy": "default-src * 'unsafe-inline'",
              "set-cookie": "opsifier_session=mine",
              "x-accel-redirect": "/internal",
              "clear-site-data": '"*"',
              location: "https://elsewhere.example",
              refresh: "0; url=https://elsewhere.example",
            },
          })
        : real(request, ...rest),
    );
    const { headers } = await get(`${FRONT}/deployments`);
    expect(headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    for (const name of [
      "set-cookie",
      "x-accel-redirect",
      "clear-site-data",
      "location",
      "refresh",
      "x-opsifier-page-policy",
    ]) {
      expect([name, headers.get(name)]).toEqual([name, null]);
    }
    // This panel's own answers keep its own policy.
    const own = await get(`${SHOP}/services/api`);
    expect(own.headers.get("content-security-policy")).toContain("default-src 'self'");
  });
});
