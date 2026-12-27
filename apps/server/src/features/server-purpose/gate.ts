import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { isProtectedPurpose, isValidHostname } from "@opsifier/contract";
import bcrypt from "bcryptjs";
import { and, eq } from "drizzle-orm";
import type { Context } from "hono";
import { setCookie } from "hono/cookie";
import { z } from "zod";
import type { Principal } from "../../core/auth/credentials";
import { requestMeta, requestScheme } from "../../core/auth/middleware";
import type { ApiApp, AppDeps, AppEnv } from "../../core/context";
import type { DbHandle } from "../../core/db";
import { customDomains, domains, nodeServices, siteRelays } from "../../core/db/schema";
import { PAGE_POLICY_HEADER } from "../../core/page-policy";
import { DEFAULT_PANEL_UPSTREAM_URL, PROXY_PAGES_PREFIX } from "../../core/proxy";
import type { Secrets } from "../../core/secrets";
import { accessOf, canSeeProject } from "../access/rules";
import { askEveryNode } from "../nodes/gather";
import { escapeHtml, PANEL_PAGE_STYLE, renderPanelPage, renderProxyPage } from "../proxy-pages/render";
import { pickLanguage } from "../proxy-pages/strings";
import { toolRoutes } from "../service-tabs/domains/repo";
import { GATE_COOKIE, GATE_PASS_PAGE, GATE_PASS_PATH, REALM } from "../services/compile/protection";
import { safeReturnPath } from "../studio/signin";
import { needsTwoFactorSetup } from "../two-factor-policy/service";
import type { ProtectionState } from "./repo";
import { protectionInForce } from "./shared";

/**
 * The server's gate, the password every site of a server that is not in production asks for, remembers
 * a browser. Traefik asks the panel about a request that does not carry the gate's cookie: with the
 * right password, the panel gives the browser that cookie, for a week, and every request carrying it
 * goes through without the password, a service worker's included. Browsers send a password typed
 * once with what a page asks, but not with what its service worker asks: without the cookie, a site
 * with a service worker asked for the password again and again.
 *
 * A site sees the cookie, as it sees every cookie of its own host, so its value is good on that host
 * only, and for two weeks at most: it changes every week, and as soon as the gate's users change.
 */

/** Where Traefik asks the panel about a request that does not carry the gate's cookie. */
export const GATE_CHECK_PATH = `${PROXY_PAGES_PREFIX}/gate`;
/** How long a browser is remembered on a site, one week, the time the cookie's value lasts. */
const REMEMBER_SECONDS = 7 * 24 * 60 * 60;
const WEEK_MS = REMEMBER_SECONDS * 1000;
/** How long a password that was right is taken as right, so that a client without cookies stays fast. */
const CHECKED_MS = 5 * 60 * 1000;
const MAX_CHECKED = 2000;
/** Wrong passwords one address may try, before it waits. The same wrong one again is not counted. */
const FAILURES = { limit: 30, windowMs: 5 * 60 * 1000 };
/** Passwords checked at once. bcrypt is slow on purpose: past this, a request is asked to come back. */
const MAX_CHECKING = 8;
/** Checked against when the user does not exist, so that an answer takes as long either way. */
let dummyHash: string | null = null;

export const BCRYPT_HASH = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;
export const SAFE_USERNAME = /^[A-Za-z0-9._@-]+$/;

/** The gate's users as Traefik reads them, `user:bcrypt`, leaving out any entry that is not sound. */
export function gateUsersOf(state: Pick<ProtectionState, "users">): string[] {
  return state.users
    .filter((user) => SAFE_USERNAME.test(user.username) && BCRYPT_HASH.test(user.passwordHash))
    .map((user) => `${user.username}:${user.passwordHash}`);
}

/** What a server's routes need to remember browsers: where to ask, the key to the cookie, and the time. */
export interface GateRemembering {
  address: string;
  secrets: Pick<Secrets, "fingerprint">;
  now: () => number;
}

export const gateRemembering = (deps: Pick<AppDeps, "config" | "secrets" | "now">): GateRemembering => ({
  address: `${deps.config.panelUpstream ?? DEFAULT_PANEL_UPSTREAM_URL}${GATE_CHECK_PATH}`,
  secrets: deps.secrets,
  now: deps.now,
});

/** The week a moment falls in, counted from 1970: the cookie's value changes with it. */
export const gateWeek = (now: number): number => Math.floor(now / WEEK_MS);

/** The cookie's value on one host, for these users, in one week: of no use to guess, nor anywhere else. */
export function gateToken(
  secrets: Pick<Secrets, "fingerprint">,
  users: readonly string[],
  host: string,
  week: number,
): string {
  return secrets.fingerprint(JSON.stringify([[...users].sort(), host, week]), "server-gate-cookie");
}

/**
 * The values a host's routes let through: this week's; last week's, for a browser remembered then,
 * which keeps its cookie for a week; and next week's, so that routes written late in a week already
 * take what the panel hands out once it has turned.
 */
export function gateTokens(
  secrets: Pick<Secrets, "fingerprint">,
  users: readonly string[],
  host: string,
  now: number,
): string[] {
  const week = gateWeek(now);
  return [week - 1, week, week + 1].map((one) => gateToken(secrets, users, host, one));
}

/** Whether a Basic header names one of the users, with their password. */
async function isRight(header: string, users: readonly string[]): Promise<boolean> {
  const decoded = Buffer.from(header.slice("Basic ".length).trim(), "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  if (colon <= 0) {
    return false;
  }
  const username = decoded.slice(0, colon);
  const password = decoded.slice(colon + 1);
  // On a node, somebody of this server and somebody of its panel's can go by the same name.
  const lines = users.filter((one) => one.slice(0, one.indexOf(":")) === username);
  if (lines.length === 0) {
    dummyHash ??= await bcrypt.hash("opsifier-gate", 10);
    await bcrypt.compare(password, dummyHash);
    return false;
  }
  for (const line of lines) {
    // Traefik writes bcrypt's 2y, the same as 2b.
    const hash = line.slice(line.indexOf(":") + 1).replace(/^\$2y\$/, "$2b$");
    if (await bcrypt.compare(password, hash)) {
      return true;
    }
  }
  return false;
}

/**
 * The site a request is for, as the proxy names it, in the form a route's rule names it: lower case,
 * without a port or a final dot. Traefik writes the header itself, from the request it is asked about.
 */
function siteOf(c: Context<AppEnv>): string | null {
  const host = (c.req.header("x-forwarded-host") ?? "")
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, "")
    .replace(/\.$/, "");
  return isValidHostname(host) ? host : null;
}

/**
 * Who is trying, for the count of wrong passwords: an address, or for IPv6 the /64 it belongs to,
 * since one subscriber usually holds a whole /64 and could otherwise try from every address in it.
 */
export function attemptKey(address: string): string {
  if (isIP(address) !== 6) {
    return address;
  }
  const [head = "", tail] = address.toLowerCase().split("%")[0]?.split("::") ?? [];
  const groups = (part: string | undefined) => (part === undefined || part === "" ? [] : part.split(":"));
  const width = (parts: string[]) => parts.reduce((sum, part) => sum + (part.includes(".") ? 2 : 1), 0);
  const left = groups(head);
  const right = groups(tail);
  const zeros =
    tail === undefined ? [] : Array<string>(Math.max(8 - width(left) - width(right), 0)).fill("0");
  const prefix = [...left, ...zeros, ...right]
    .slice(0, 4)
    .map((group) => Number.parseInt(group, 16).toString(16));
  return `${prefix.join(":")}::/64`;
}

/** Whether the browser reached the site over HTTPS, so that the cookie never goes out over HTTP. */
function overHttps(c: Context<AppEnv>, deps: AppDeps): boolean {
  // Traefik says it itself, so this is right even where the panel was not told to trust it; a client
  // that asks the panel directly can only make its own cookie stricter.
  const proto = c.req.header("x-forwarded-proto")?.split(",").at(-1)?.trim().toLowerCase();
  return proto === "https" || proto === "wss" || requestMeta(c, deps.config).secure;
}

/** Gives the browser the gate's cookie for this site, for a week, as the right password does. */
function rememberBrowser(
  c: Context<AppEnv>,
  deps: AppDeps,
  users: readonly string[],
  site: string,
  now: number,
): void {
  setCookie(c, GATE_COOKIE, gateToken(deps.secrets, users, site, gateWeek(now)), {
    path: "/",
    maxAge: REMEMBER_SECONDS,
    httpOnly: true,
    secure: overHttps(c, deps),
    sameSite: "Lax",
  });
}

export function registerGateCheck(app: ApiApp, deps: AppDeps): void {
  // Digests of the Basic headers checked lately, right or wrong, until when.
  const right = new Map<string, number>();
  const wrong = new Map<string, number>();
  const keep = (map: Map<string, number>, key: string, until: number) => {
    if (map.size >= MAX_CHECKED) {
      map.clear();
    }
    map.set(key, until);
  };
  let checking = 0;

  const challenge = (c: Context<AppEnv>) => {
    c.header("WWW-Authenticate", `Basic realm="${REALM}"`);
    return c.text("401 Unauthorized\n", 401);
  };

  app.get(GATE_CHECK_PATH, async (c) => {
    c.header("Cache-Control", "no-store");
    const state = protectionInForce(deps.db);
    const users = gateUsersOf(state);
    const header = c.req.header("authorization") ?? "";
    const site = siteOf(c);
    if (
      !isProtectedPurpose(state.purpose) ||
      users.length === 0 ||
      site === null ||
      !header.startsWith("Basic ")
    ) {
      return challenge(c);
    }
    const now = deps.now();
    const digest = createHash("sha256")
      .update(`${users.join("\n")}\0${header}`)
      .digest("hex");
    if ((right.get(digest) ?? 0) <= now) {
      if ((wrong.get(digest) ?? 0) > now) {
        return challenge(c);
      }
      if (checking >= MAX_CHECKING) {
        c.header("Retry-After", "1");
        return c.text("503 Service Unavailable\n", 503);
      }
      // The address as the rest of the panel reads it: the proxy's word only when the proxy is trusted.
      const attempt = deps.rateLimiter.consume([
        { key: `server-gate:${attemptKey(requestMeta(c, deps.config).ip)}`, rule: FAILURES },
      ]);
      checking += 1;
      let isValid: boolean;
      try {
        isValid = await isRight(header, users);
      } finally {
        checking -= 1;
      }
      if (!isValid) {
        keep(wrong, digest, now + CHECKED_MS);
        return challenge(c);
      }
      attempt.refund();
      keep(right, digest, now + CHECKED_MS);
    }
    rememberBrowser(c, deps, users, site, now);
    return c.body(null, 200);
  });
}

/** On the panel: the hop that opens one of this server's sites, through its gate for someone signed in. */
export const OPEN_SITE_PATH = "/api/v1/server-purpose/open";
/** How long a pass is good for: the hop sends the browser on with it at once. */
const PASS_TTL_MS = 60_000;
const MAX_PASSES = 10_000;

/** Passes from the panel to a protected site: in memory, good once and for a minute, on one host. */
export class GatePasses {
  private readonly passes = new Map<string, { host: string; expires: number }>();

  constructor(private readonly now: () => number) {}

  issue(host: string): string {
    const now = this.now();
    for (const [pass, entry] of this.passes) {
      if (entry.expires <= now) {
        this.passes.delete(pass);
      }
    }
    if (this.passes.size >= MAX_PASSES) {
      this.passes.clear();
    }
    const pass = randomBytes(32).toString("base64url");
    this.passes.set(pass, { host, expires: now + PASS_TTL_MS });
    return pass;
  }

  /** Whether a pass is good on this host, which it is once only, whatever the answer. */
  redeem(pass: string, host: string): boolean {
    const entry = this.passes.get(pass);
    this.passes.delete(pass);
    return entry !== undefined && entry.expires > this.now() && entry.host === host;
  }
}

/** One of this server's sites, on one host: a service's domain, a database's web tool, or one of the panel's own list. */
interface Site {
  host: string;
  https: boolean;
  /** The projects of the services that answer on it. */
  projects: string[];
}

/** The site on a host, when this server has one there by that exact name: a wildcard names none. */
function siteNamed(db: DbHandle, host: string): Site | null {
  const own = db
    .select({ projectName: domains.projectName, https: domains.https })
    .from(domains)
    .where(and(eq(domains.host, host), eq(domains.wildcard, false)))
    .all();
  const listed = db
    .select({ https: customDomains.https })
    .from(customDomains)
    .where(and(eq(customDomains.host, host), eq(customDomains.wildcard, false)))
    .all();
  // A database's web tools are always served over HTTPS.
  const tools = toolRoutes(db).filter((route) => route.host === host);
  // On a node, with visitors who come through here: this server's gate is the one to walk past.
  const relayed = db
    .select({ projectName: nodeServices.projectName, https: siteRelays.https })
    .from(siteRelays)
    .innerJoin(nodeServices, eq(siteRelays.serviceId, nodeServices.serviceId))
    .where(and(eq(siteRelays.host, host), eq(siteRelays.wildcard, false), eq(siteRelays.direct, false)))
    .all();
  if (own.length + listed.length + tools.length + relayed.length === 0) {
    return null;
  }
  return {
    host,
    https: tools.length > 0 || [...own, ...listed, ...relayed].some((row) => row.https),
    projects: [
      ...new Set([
        ...[...own, ...relayed].map((row) => row.projectName),
        ...tools.flatMap((route) => (route.project === null ? [] : [route.project])),
      ]),
    ],
  };
}

/** The host a link names, and the path on it to land on, read the way a browser reads the link. */
function linkTarget(given: string | undefined): { host: string; to: string } | null {
  if (given === undefined || !URL.canParse(given)) {
    return null;
  }
  const url = new URL(given);
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if ((url.protocol !== "https:" && url.protocol !== "http:") || !isValidHostname(host)) {
    return null;
  }
  return { host, to: safeReturnPath(`${url.pathname}${url.search}${url.hash}`) };
}

/**
 * Whether someone at a browser may walk past the gate of a site: an administrator, for every site;
 * anyone else, for a site of a project they can see. The gate's cookie lets that browser in for a
 * week, the same as the password, which an administrator can read and give anyone anyway.
 */
function mayPass(db: DbHandle, principal: Principal | null, site: Site): boolean {
  if (principal?.kind !== "session" || needsTwoFactorSetup(db, principal.user)) {
    return false;
  }
  const access = accessOf(db, principal);
  return access.admin || site.projects.some((project) => canSeeProject(access, project));
}

/** How a site opens: where it is, and a pass for its gate when the caller may walk past it. */
const siteOpening = z.object({ origin: z.string(), pass: z.string().nullable() });
type SiteOpening = z.infer<typeof siteOpening>;

/** The one script of the hop's page, allowed by its digest and nothing else. */
const SUBMIT_SCRIPT = "document.forms[0].submit();";
const SUBMIT_DIGEST = createHash("sha256").update(SUBMIT_SCRIPT).digest("base64");

const HOP_WORDS = {
  en: {
    title: "Opening the site",
    opening: (host: string) => `Opening ${host}…`,
    leads: (host: string) => `This link leads to ${host}`,
    check: (node: string) =>
      `The site is on the server ${node}. Continue if this is the address you expected.`,
    go: "Continue",
  },
  fr: {
    title: "Ouverture du site",
    opening: (host: string) => `Ouverture de ${host}…`,
    leads: (host: string) => `Ce lien mène à ${host}`,
    check: (node: string) =>
      `Ce site est sur le serveur ${node}. Continuez si c'est bien l'adresse que vous attendiez.`,
    go: "Continuer",
  },
} as const;

const HOP_STYLE_DIGEST = createHash("sha256").update(PANEL_PAGE_STYLE).digest("base64");

interface Hop {
  origin: string;
  /** The page of the site to land on. */
  to: string;
  /** Null for a site that opens without one. */
  pass: string | null;
  /** The node to name, on a page that waits for a click. Null for one that goes on by itself. */
  waitsFor: string | null;
}

/**
 * The hop's page: a form that sends the pass to the site's address for passes, at once. In the body
 * of a request, a pass is never in an address, where the site's own scripts could read it, nor in a
 * history or a log; and the service worker of a site that answers every page from its cache, which
 * would keep a request for that address from ever reaching the proxy, leaves a form's request alone.
 */
function hopPage({ origin, to, pass, waitsFor }: Hop, language: "en" | "fr"): string {
  const words = HOP_WORDS[language];
  const { host } = new URL(origin);
  const go = `<button class="action" type="submit">${words.go}</button>`;
  const onward =
    pass === null
      ? `<p><a class="action" href="${escapeHtml(`${origin}${to}`)}">${words.go}</a></p>`
      : `<form method="post" action="${escapeHtml(`${origin}${GATE_PASS_PATH}`)}"><input type="hidden" name="pass" value="${escapeHtml(pass)}"><input type="hidden" name="to" value="${escapeHtml(to)}">${waitsFor === null ? `<noscript>${go}</noscript>` : go}</form>`;
  const script = waitsFor === null ? `<script>${SUBMIT_SCRIPT}</script>` : "";
  return renderPanelPage({
    language,
    documentTitle: words.title,
    title: waitsFor === null ? words.opening(host) : words.leads(host),
    message: waitsFor === null ? "" : words.check(waitsFor),
    action: `${onward}${script}`,
  });
}

/**
 * Whether someone signed in followed this link on the panel's own pages. A browser says which site a
 * request comes from. It doesn't over plain HTTP, where a session only opens with a secret that those
 * pages alone have.
 */
const followedHere = (c: Context<AppEnv>, deps: AppDeps): boolean =>
  requestScheme(c, deps.config) === "http" || c.req.header("sec-fetch-site") === "same-origin";

/**
 * Opening a protected site from the panel without its password. The panel's link goes through a hop
 * of its own, which hands someone who may open the site a pass good once, for a minute, on that one
 * host, in a form its page sends at once to the site's own address for passes. The proxy brings that
 * address back to the panel, which turns the pass into the gate's cookie, as the right password does,
 * and sends the browser on to the page it was going to. Anyone else, and every site of a server in
 * production, goes straight to the site.
 *
 * That a site is on a node is that node's word, and somebody else may have the node: it could have the
 * panel send people to any address. So nodes are asked for someone signed in only, and a link that was
 * not followed on the panel's own pages says where it leads and waits for a click.
 */
export function registerGatePass(app: ApiApp, deps: AppDeps): void {
  const passes = new GatePasses(deps.now);

  /** Null when no site of this server is on that host. */
  const openHere = (host: string, principal: Principal | null): SiteOpening | null => {
    const site = siteNamed(deps.db, host);
    if (site === null) {
      return null;
    }
    const state = protectionInForce(deps.db);
    const walksPast =
      isProtectedPurpose(state.purpose) && gateUsersOf(state).length > 0 && mayPass(deps.db, principal, site);
    return {
      origin: `${site.https ? "https" : "http"}://${site.host}`,
      pass: walksPast ? passes.issue(site.host) : null,
    };
  };

  /** A node names no other host than the one it was asked. */
  const openOnNode = async (
    c: Context<AppEnv>,
    host: string,
  ): Promise<(SiteOpening & { node: string }) | null> => {
    for (const { node, value } of await askEveryNode(deps, c, siteOpening)) {
      if (value !== null && (value.origin === `https://${host}` || value.origin === `http://${host}`)) {
        return { ...value, node: node.name };
      }
    }
    return null;
  };

  app.get(OPEN_SITE_PATH, async (c) => {
    c.header("Cache-Control", "no-store");
    const language = pickLanguage(c.req.header("accept-language"));
    const principal = c.get("principal");
    const target = linkTarget(c.req.query("url"));
    const here = target === null ? null : openHere(target.host, principal);
    const there =
      target === null || here !== null || principal?.kind !== "session"
        ? null
        : await openOnNode(c, target.host);
    const opening = here ?? there;
    if (target === null || opening === null) {
      // Only a site of these servers: the hop sends nobody anywhere else.
      return c.html(renderProxyPage("not-found", language).html, 404);
    }
    if (deps.config.link !== null) {
      // The page is the panel's to write: a node only says what it takes.
      return c.json(opening);
    }
    const { origin, pass } = opening;
    const waitsFor = there === null || followedHere(c, deps) ? null : there.node;
    if (pass === null && waitsFor === null) {
      return c.redirect(`${origin}${target.to}`, 302);
    }
    c.header(
      PAGE_POLICY_HEADER,
      `default-src 'none'; script-src 'sha256-${SUBMIT_DIGEST}'; style-src 'sha256-${HOP_STYLE_DIGEST}'; form-action ${origin}; base-uri 'none'; frame-ancestors 'none'`,
    );
    return c.html(hopPage({ origin, to: target.to, pass, waitsFor }, language));
  });

  // On a site's own address, through the proxy: a good pass becomes the gate's cookie, and the browser
  // goes on to its page either way, where the gate asks for the password if it has to.
  app.post(GATE_PASS_PAGE, async (c) => {
    c.header("Cache-Control", "no-store");
    const site = siteOf(c);
    const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    const pass = typeof form.pass === "string" ? form.pass : "";
    if (site !== null && passes.redeem(pass, site)) {
      const state = protectionInForce(deps.db);
      const users = gateUsersOf(state);
      if (isProtectedPurpose(state.purpose) && users.length > 0) {
        rememberBrowser(c, deps, users, site, deps.now());
      }
    }
    return c.redirect(landing(c, deps, site, typeof form.to === "string" ? form.to : undefined), 303);
  });

  // Passes come in a form only: an address that carries one is a page anyone may have read.
  app.all(GATE_PASS_PAGE, (c) => {
    c.header("Cache-Control", "no-store");
    return c.redirect(landing(c, deps, siteOf(c), undefined), 303);
  });
}

/** Where on the site the browser lands: a path of the site's own, in full, on the site's own name. */
function landing(c: Context<AppEnv>, deps: AppDeps, site: string | null, to: string | undefined): string {
  const path = safeReturnPath(to);
  return site === null ? path : `${overHttps(c, deps) ? "https" : "http"}://${site}${path}`;
}
