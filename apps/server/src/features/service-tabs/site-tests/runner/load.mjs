/**
 * Visitors for a measure. `load` has many of them ask each copy of a service for pages, one after the other and as
 * fast as they get them. `watch` has a few ask the site for its pages, as anyone would, for as long as it is told to.
 */
import { lookup } from "node:dns/promises";
import { existsSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const MAX_REDIRECTS = 5;
/** How long a page gets to answer before it counts as failed. */
const PATIENCE_MS = 30_000;
/** How often the copies under load are looked for again. */
const LOOK_EVERY_MS = 500;
/** Good answers in a row before a site that failed is taken to be back. */
const HOLDS = 5;

const AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 OpsifierLoad/1.0";

const good = (status) => status >= 200 && status < 300;
export const isGood = ({ status }) => typeof status === "number" && good(status);

/** What a request that got no good answer came to: its status, or what happened to it. */
export const nameOf = ({ status }) => String(status);

/**
 * One request, its answer read to the end. Never rejects: `status` is the code, `timeout`, or `cut` for a connection
 * that was refused or dropped.
 */
export function ask({ url, address, headers, agent, patienceMs = PATIENCE_MS }) {
  const { request } = url.protocol === "https:" ? https : http;
  const from = performance.now();
  return new Promise((resolve) => {
    const end = (status, location = null) => resolve({ status, location, tookMs: performance.now() - from });
    const sent = request(
      {
        host: address ?? url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        agent,
        // Whoever measures a site has it on their own server: what it shows them is not in question here.
        rejectUnauthorized: false,
        ...(isIP(url.hostname) === 0 && { servername: url.hostname }),
        headers: {
          accept: "text/html,application/xhtml+xml,*/*;q=0.8",
          "accept-encoding": "gzip, deflate, br",
          "accept-language": "en,fr;q=0.8",
          "user-agent": AGENT,
          host: url.host,
          ...headers,
        },
      },
      (response) => {
        response.on("end", () => end(response.statusCode, response.headers.location ?? null));
        response.on("error", () => end("cut"));
        response.on("close", () => end("cut"));
        response.resume();
      },
    );
    const limit = setTimeout(() => {
      end("timeout");
      sent.destroy();
    }, patienceMs);
    sent.on("error", () => end("cut"));
    sent.on("close", () => clearTimeout(limit));
    sent.end();
  });
}

/** A mistake that whoever asked can put right, rather than one of this program. */
class Problem extends Error {
  constructor(code, detail) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

/** Where a page of the site ends up: most fronts send `/` on to a language. Only good answers can be measured. */
export async function resolvePage(origin, path, visit) {
  let url = new URL(path, origin);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const answer = await visit(url);
    if (isGood(answer)) {
      return `${url.pathname}${url.search}`;
    }
    if (typeof answer.status !== "number" || answer.status < 300 || answer.status > 399 || !answer.location) {
      throw new Problem("page", { path, what: nameOf(answer) });
    }
    const next = new URL(answer.location, url);
    if (next.hostname !== url.hostname) {
      throw new Problem("sent-away", { path, what: next.hostname });
    }
    url = new URL(`${next.pathname}${next.search}`, origin);
  }
  throw new Problem("page", { path, what: "redirects" });
}

/** The path an app is asked for, once its proxy took one prefix off and put the other in front. */
export function pathInside(path, { strip, prefix }) {
  const isUnder = strip !== "" && (path === strip || path.startsWith(`${strip}/`));
  return `${prefix}${isUnder ? path.slice(strip.length) || "/" : path}`;
}

/** The address of every copy that runs, as Swarm names them to the networks the service is on. */
const addressesOf = async (name) =>
  (await lookup(`tasks.${name}`, { all: true, family: 4 }).catch(() => [])).map(({ address }) => address);

/** The same, once there are as many as were asked for. */
async function copiesOf(name, wanted, patienceMs) {
  const until = Date.now() + patienceMs;
  for (;;) {
    const found = await addressesOf(name);
    if (found.length === wanted) {
      return found;
    }
    if (Date.now() >= until) {
      throw new Problem("copies", { wanted, found: found.length });
    }
    await sleep(500);
  }
}

/** The value below which a share of them are. They are sorted. */
export const percentile = (sorted, share) =>
  sorted.length === 0 ? null : sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * share) - 1)];

const round = (value) => (value === null ? null : Math.round(value * 10) / 10);

/** What a measure adds up to. The times are those of good answers: a refusal can be very fast. */
export function summarize(paths, answers, elapsedMs) {
  const pages = paths.map((path, index) => {
    const mine = answers.filter(({ page }) => page === index);
    const times = mine
      .filter(isGood)
      .map(({ tookMs }) => tookMs)
      .sort((a, b) => a - b);
    return {
      path,
      requests: mine.length,
      failed: mine.length - times.length,
      p50Ms: round(percentile(times, 0.5)),
      p95Ms: round(percentile(times, 0.95)),
    };
  });
  const times = answers
    .filter(isGood)
    .map(({ tookMs }) => tookMs)
    .sort((a, b) => a - b);
  const failures = new Map();
  for (const answer of answers) {
    if (!isGood(answer)) {
      failures.set(nameOf(answer), (failures.get(nameOf(answer)) ?? 0) + 1);
    }
  }
  return {
    requests: answers.length,
    failed: answers.length - times.length,
    perSecond: elapsedMs === 0 ? 0 : round((times.length * 1000) / elapsedMs),
    p50Ms: round(percentile(times, 0.5)),
    p95Ms: round(percentile(times, 0.95)),
    p99Ms: round(percentile(times, 0.99)),
    failures: [...failures].map(([what, count]) => ({ what, count })).sort((a, b) => b.count - a.count),
    pages,
  };
}

const agentFor = (url) =>
  new (url.protocol === "https:" ? https : http).Agent({ keepAlive: true, maxSockets: 1 });

/**
 * The places that visitors share out between them, one for each copy. Docker starts another copy for one that ends, at
 * another address: its visitors find it there. Those of a copy that nothing takes the place of stay where they are,
 * and count what they don't get.
 */
function follow(addresses, look) {
  const places = addresses.map((address) => ({ address, agents: new Set() }));
  const looking = setInterval(async () => {
    const found = await look();
    const added = found.filter((address) => places.every((place) => place.address !== address));
    for (const place of places.filter(({ address }) => !found.includes(address)).slice(0, added.length)) {
      place.address = added.shift();
      // An address that nobody has gives no answer and no refusal: whoever still waits there is lost.
      for (const agent of place.agents) {
        agent.destroy();
      }
    }
  }, LOOK_EVERY_MS);
  return { places, leave: () => clearInterval(looking) };
}

/** `find` is who knows where the copies are, and `look` where they are at this moment. */
export async function load(input, find = copiesOf, look = addressesOf) {
  const { service, copies, startMs } = input;
  const { places, leave } = follow(await find(service, copies, startMs), () => look(service));
  try {
    return await loadPlaces(input, places);
  } finally {
    leave();
  }
}

async function loadPlaces(input, places) {
  const { origin, port, protocol, visitors, seconds, warmMs, startMs, patienceMs } = input;
  const site = new URL(origin);
  // What the proxy tells an app of its visitor, so that it answers as it does behind it.
  const headers = {
    host: site.host,
    "x-forwarded-for": "192.0.2.1",
    "x-forwarded-host": site.host,
    "x-forwarded-port": site.port || (site.protocol === "https:" ? "443" : "80"),
    "x-forwarded-proto": site.protocol.slice(0, -1),
    ...(input.strip !== "" && { "x-forwarded-prefix": input.strip }),
  };
  const at = (url) =>
    new URL(`${protocol}://${site.hostname}:${port}${pathInside(url.pathname, input)}${url.search}`);
  const visit = (place, agent) => (url) =>
    ask({ url: at(url), address: place.address, headers, agent, patienceMs });

  // A copy can be running for Docker long before its program listens.
  const until = Date.now() + startMs;
  for (const place of places) {
    for (;;) {
      const { status } = await visit(place)(new URL(input.paths[0], site));
      if (typeof status === "number" && status < 500) {
        break;
      }
      if (Date.now() >= until) {
        throw new Problem("not-ready", { path: input.paths[0], what: String(status) });
      }
      await sleep(500);
    }
  }
  const paths = [];
  for (const path of input.paths) {
    paths.push(await resolvePage(site, path, visit(places[0])));
  }

  let count = 0;
  const own = (path) => {
    count += 1;
    return `${path}${path.includes("?") ? "&" : "?"}opsifier-load=${Date.now().toString(36)}-${count}`;
  };
  const crowd = async (deadline, note) => {
    await Promise.all(
      Array.from({ length: visitors }, async (_, visitor) => {
        const agent = agentFor(at(site));
        const place = places[visitor % places.length];
        place.agents.add(agent);
        const go = visit(place, agent);
        for (let turn = visitor; performance.now() < deadline; turn += 1) {
          const page = turn % paths.length;
          const path = paths[page];
          const { status, tookMs } = await go(new URL(input.uncached ? own(path) : path, site));
          note({ page, status, tookMs });
          if (typeof status !== "number") {
            // A server that is gone refuses at once: asking it thousands of times tells no more.
            await sleep(100);
          }
        }
        place.agents.delete(agent);
        agent.destroy();
      }),
    );
  };
  await crowd(performance.now() + warmMs, () => {});
  const answers = [];
  const startedAt = Date.now();
  const processor = process.cpuUsage();
  const from = performance.now();
  // Until the last page that came. A visitor can wait for one that never does long after the others have left.
  let to = from + seconds * 1000;
  await crowd(to, (answer) => {
    answers.push(answer);
    if (isGood(answer)) {
      to = Math.max(to, performance.now());
    }
  });
  const elapsedMs = to - from;
  const { user, system } = process.cpuUsage(processor);
  return {
    paths,
    ...summarize(paths, answers, elapsedMs),
    startedAt,
    endedAt: startedAt + Math.round(elapsedMs),
    /** How much of one core asking took: near all of it, the service was faster than this program. */
    askerBusy: round((user + system) / 1000 / elapsedMs),
  };
}

export async function watch(input, output) {
  const { origin, address, cookies, credentials, paths, visitors, pauseMs, endFile, maxMs, startMs } = input;
  const site = new URL(origin);
  const headers = {
    ...(cookies.length > 0 && { cookie: cookies.map(({ name, value }) => `${name}=${value}`).join("; ") }),
    ...(credentials !== null && {
      authorization: `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64")}`,
    }),
  };
  const visit = (agent) => (url) => ask({ url, address, headers, agent, patienceMs: 10_000 });
  const until = Date.now() + startMs;
  for (const path of paths) {
    for (;;) {
      const answer = await visit()(new URL(path, site));
      if (isGood(answer)) {
        break;
      }
      if (Date.now() >= until) {
        throw new Problem("page", { path, what: nameOf(answer) });
      }
      await sleep(500);
    }
  }
  await writeFile(join(output, "watching"), "");

  const answers = [];
  const last = Date.now() + maxMs;
  const isBack = () => answers.slice(-HOLDS).every(({ isGood: held }) => held);
  const isOver = () => Date.now() >= last || (existsSync(endFile) && isBack());
  await Promise.all(
    Array.from({ length: visitors }, async (_, visitor) => {
      const agent = agentFor(site);
      await sleep((visitor * pauseMs) / visitors);
      for (let turn = visitor; !isOver(); turn += 1) {
        const answer = await visit(agent)(new URL(paths[turn % paths.length], site));
        answers.push({ at: Date.now(), isGood: isGood(answer), what: nameOf(answer) });
        await sleep(pauseMs);
      }
      agent.destroy();
    }),
  );
  return { answers };
}

async function main() {
  const [, , inputFile, output] = process.argv;
  const { readFile } = await import("node:fs/promises");
  const input = JSON.parse(await readFile(inputFile, "utf8"));
  const result = await (input.mode === "load" ? load(input) : watch(input, output)).catch((error) => {
    if (error instanceof Problem) {
      return { problem: { code: error.code, ...error.detail } };
    }
    throw error;
  });
  const file = join(output, "load.json");
  await writeFile(`${file}.part`, JSON.stringify(result));
  await rename(`${file}.part`, file);
}

if (process.argv[1]?.endsWith("load.mjs") && process.argv.length > 3) {
  await main();
}
