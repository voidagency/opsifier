import type { FakeDriver } from "../../core/docker";

/** Method, path, status, and the fastest and slowest answer in ms. */
type Request = [string, string, number, number, number];

const GHOST: readonly Request[] = [
  ["GET", "/", 200, 31, 64],
  ["GET", "/assets/built/screen.css?v=8c3e1f2a90", 200, 2, 6],
  ["GET", "/welcome/", 200, 24, 52],
  ["GET", "/content/images/2026/11/harbour.jpg", 200, 5, 14],
  ["GET", "/ghost/api/content/posts/?limit=6", 200, 14, 37],
  ["GET", "/rss/", 200, 12, 29],
  ["GET", "/tag/news/", 200, 21, 44],
  ["POST", "/members/api/send-magic-link/", 201, 96, 158],
  ["GET", "/sitemap.xml", 200, 9, 22],
  ["GET", "/about/", 200, 22, 48],
  ["GET", "/winter-opening-hours/", 200, 26, 57],
  ["GET", "/assets/built/casper.js?v=8c3e1f2a90", 304, 1, 4],
  ["GET", "/content/images/size/w600/2026/12/team.jpg", 200, 6, 18],
  ["GET", "/members/api/member/", 204, 3, 9],
  ["GET", "/favicon.ico", 200, 1, 3],
  ["GET", "/ghost/api/content/settings/", 200, 8, 19],
  ["GET", "/new-menu-this-week/", 200, 27, 61],
  ["GET", "/robots.txt", 200, 1, 4],
  ["GET", "/author/sara/", 200, 19, 41],
  ["GET", "/page/2/", 200, 30, 66],
];

const GHOST_START = [
  "INFO Ghost is running in production...",
  "INFO Ctrl+C to shut down",
  "INFO Database is in a ready state.",
  "INFO Ghost server started in 1.874s",
  "INFO URL Service Ready in 412ms",
];

/** Monitor number, name, and the fastest and slowest answer in ms. */
const MONITORS: readonly [number, string, number, number][] = [
  [1, "Shop", 31, 58],
  [2, "Blog", 29, 63],
  [3, "Tools", 8, 19],
];

const TOOLS = [
  "/",
  "/assets/index-4b1e2f.js",
  "/base64-string-converter",
  "/uuid-generator",
  "/json-prettify",
  "/hash-text",
  "/qrcode-generator",
];

const EVERY_MS = 1700;

/**
 * Plausible traffic in the logs of the sample services, so that following them live shows something.
 * A fixed seed keeps it the same from one start to the next. Returns what stops it.
 */
export function startDemoLogs(docker: FakeDriver): () => void {
  let seed = 20261206;
  const next = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    // The low bits of this generator repeat quickly: only the high ones are used.
    return Math.floor(seed / 65536);
  };
  const within = (low: number, high: number) => low + (next() % (high - low + 1));

  let lastGhost = -1;
  const ghost = (): string => {
    let index = next() % GHOST.length;
    if (index === lastGhost) {
      index = (index + 1 + (next() % (GHOST.length - 1))) % GHOST.length;
    }
    lastGhost = index;
    const [method, path, status, low, high] = GHOST[index] as Request;
    return `INFO "${method} ${path}" ${status} ${within(low, high)}ms`;
  };
  const kuma = (): string => {
    const [id, name, low, high] = MONITORS[next() % MONITORS.length] as [number, string, number, number];
    return `[MONITOR] INFO: Monitor #${id} '${name}': Successful Response: ${within(low, high)} ms | Interval: 60 seconds | Type: http`;
  };
  const tools = (): string => {
    const path = TOOLS[next() % TOOLS.length] as string;
    return `10.0.1.4 - - "GET ${path} HTTP/1.1" 200 ${path.endsWith(".js") ? 412883 : 1834}`;
  };

  const feeds: [string, readonly string[], () => string][] = [
    ["blog_ghost", GHOST_START, ghost],
    ["monitoring_uptime-kuma", [], kuma],
    ["apps_it-tools", [], tools],
  ];
  const written = new Map<string, number>();
  const timer = setInterval(() => {
    for (const [name, start, line] of feeds) {
      if (!docker.isRunning(name)) {
        // Not deployed yet, or stopped by a visitor: its start lines come again once it runs.
        written.delete(name);
        continue;
      }
      const count = written.get(name) ?? 0;
      docker.writeLog(name, count < start.length ? (start[count] as string) : line());
      written.set(name, count + 1);
    }
  }, EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
