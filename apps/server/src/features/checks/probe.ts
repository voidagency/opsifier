import { request } from "node:https";
import { isIP } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import type { TLSSocket } from "node:tls";
import type { CheckReport, ProjectManifest } from "@opsifier/contract";
import { type ResolvedDestination, resolveDestination } from "../notifications/destinations";
import { hash } from "../scenarios/engine";

type Criteria = ProjectManifest["checks"];
type Headers = Record<string, string>;
type Page = { status: number; headers: Headers; body: string; days: number; ms: number };
export type Read = (
  url: URL,
  headers: Headers,
  signal: AbortSignal,
  proxy?: ResolvedDestination,
) => Promise<Page>;
export const read: Read = async (url, headers, signal, proxy) => {
  const start = Date.now();
  // Literal addresses bypass Node's lookup callback. Keep TLS and Host tied to the service name.
  if (proxy && (url.port || isIP(url.hostname.replace(/^\[|\]$/g, "")))) throw Error();
  if (!proxy && Object.keys(headers).some((name) => /^(authorization|cookie)$/i.test(name))) throw Error();
  const endpoint = proxy ?? (await resolveDestination(url.hostname, { allowPrivate: false }));
  signal.throwIfAborted();
  return new Promise<Page>((resolve, reject) => {
    const req = request(
      url,
      {
        method: "GET",
        headers,
        signal,
        agent: false,
        family: endpoint.family,
        lookup: (_name, _opts, cb) => cb(null, endpoint.address, endpoint.family),
      },
      (res) => {
        const cert = (res.socket as TLSSocket).getPeerCertificate();
        const days = Math.floor((Date.parse(cert?.valid_to ?? "") - Date.now()) / 86400000);
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("error", reject);
        res.on("data", (b: Buffer) => {
          size += b.length;
          if (size > 2 * 1024 * 1024) res.destroy(Error());
          else chunks.push(b);
        });
        res.on("end", () => {
          const fields: Headers = {};
          for (const [k, v] of Object.entries(res.headers)) if (typeof v === "string") fields[k] = v;
          resolve({
            status: res.statusCode ?? 0,
            headers: fields,
            body: Buffer.concat(chunks).toString("utf8"),
            ms: Date.now() - start,
            days: Number.isFinite(days) ? days : -1,
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
};
export function verdict(issues: string[], baseline: string[] = [], complete = true) {
  const previous = new Set(baseline),
    current = new Set(issues);
  const added = [...current].filter((v) => !previous.has(v));
  return {
    passed: complete && !added.length,
    added,
    known: [...current].filter((v) => previous.has(v)),
    resolved: complete ? [...previous].filter((v) => !current.has(v)) : [],
  };
}
const plain = (s: string) =>
  s
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|\s+/gi, " ")
    .trim();
const validPath = (u: URL, origin: string) =>
  u.origin === origin &&
  !u.username &&
  !u.password &&
  !u.hash &&
  !u.search &&
  /^\/(?!\/)[A-Za-z0-9/_.~-]*$/.test(u.pathname);
export async function probe(
  origin: string,
  c: Criteria,
  auth: Headers,
  signal: AbortSignal,
  get: Read = read,
  interval = 500,
) {
  const observations: CheckReport["observations"] = [],
    issues: string[] = [];
  if (!origin.startsWith("https://") || new URL(origin).origin !== origin) throw Error();
  const headers: Headers = {
    "user-agent": "Opsifier-Site-Checks/1.0",
    "accept-encoding": "identity",
    ...auth,
  };
  if (c.cache === "no-cache") headers["cache-control"] = "no-cache";
  let count = 0,
    complete = true;
  const take = async (path: string, key: string, expected?: number) => {
    if (++count > 150) throw Error();
    const url = new URL(path, origin);
    if (!validPath(url, origin)) throw Error();
    if (c.cache === "query") url.searchParams.set("_opsifier", String(Date.now()));
    if (count > 1 && interval) await wait(interval, undefined, { signal });
    signal.throwIfAborted();
    try {
      const page = await get(url, headers, AbortSignal.any([signal, AbortSignal.timeout(c.timeoutMs)]));
      const { status, ms, days, body } = page;
      if ([401, 403, 407].includes(status) && status !== expected) complete = false;
      observations.push({ path: key, status, ms, days, digest: hash(body) });
      if (ms > c.timeoutMs) issues.push(key + " time");
      if (days < c.certificateDays) issues.push(key + " certificate");
      return page;
    } catch {
      signal.throwIfAborted();
      complete = false;
      issues.push(key + " unavailable");
      return null;
    }
  };
  for (const p of c.pages) {
    let path = p.path;
    for (let i = 0; i <= p.redirects.length; i++) {
      const key = p.path + "#" + i;
      const page = await take(path, key, i === p.redirects.length ? p.status : undefined);
      if (!page) break;
      const expected = p.redirects[i];
      if (expected !== undefined) {
        const next = URL.parse(page.headers.location ?? "", new URL(path, origin).href);
        if (
          ![301, 302, 303, 307, 308].includes(page.status) ||
          !page.headers.location ||
          !next ||
          !validPath(next, origin) ||
          next.pathname !== expected
        ) {
          complete = false;
          issues.push(key + " redirect");
          break;
        }
        path = expected;
        continue;
      }
      if (page.status !== p.status) issues.push(key + " status " + page.status);
      const html = page.body.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
      const content = plain(html);
      if (p.title && !plain(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? ""))
        issues.push(key + " title");
      if (p.h1 && !plain(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1] ?? "")) issues.push(key + " h1");
      for (const h of c.headers)
        if (!Object.hasOwn(page.headers, h.toLowerCase()) || !page.headers[h.toLowerCase()]?.trim())
          issues.push(key + " header " + h);
      p.includes.forEach((v, n) => {
        if (!content.includes(v)) issues.push(key + " missing " + n);
      });
      [...p.excludes, ...c.outage].forEach((v, n) => {
        if (content.toLowerCase().includes(v.toLowerCase())) issues.push(key + " forbidden " + n);
      });
    }
  }
  for (const path of c.forbidden) {
    const page = await take(path, path, 403);
    if (page && ![403, 410].includes(page.status)) issues.push(path + " exposed " + page.status);
  }
  if (c.robots) {
    const page = await take("/robots.txt", "robots");
    if (page && (page.status !== 200 || !/^\s*user-agent\s*:/im.test(page.body)))
      issues.push("robots invalid");
  }
  if (c.sitemap) {
    const page = await take(c.sitemap, "sitemap");
    if (page) {
      const urls = Array.from(page.body.matchAll(/<loc>\s*([^<]+)<\/loc>/gi), (m) => m[1]?.trim() ?? "");
      const dates = Array.from(page.body.matchAll(/<lastmod>\s*([^<]+)<\/lastmod>/gi), (m) =>
        Date.parse(m[1] ?? ""),
      );
      if (!dates.length || dates.some((v) => !Number.isFinite(v) || v > Date.now()))
        issues.push("sitemap date");
      if (page.status !== 200 || !urls.length || urls.length > 50) {
        complete = false;
        issues.push("sitemap invalid");
      } else
        for (const value of urls) {
          const u = URL.parse(value);
          const key = "sitemap " + hash(value).slice(0, 12);
          if (!u || !validPath(u, origin)) {
            complete = false;
            issues.push(key + " address");
            continue;
          }
          const entry = await take(u.pathname, key);
          if (entry && entry.status !== 200) issues.push(key + " status " + entry.status);
        }
    }
  }
  return { observations, issues, complete };
}
