/**
 * Runs inside the test container, never in the panel: opens each page of a site in Chromium, on a
 * computer's screen and on a phone's, and writes down what it saw. It follows links nowhere, fills no
 * form and presses no button. The container has Node and Playwright, and nothing else is needed.
 *
 *   node pages.mjs <input.json> <output folder>
 */
import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, devices } from "playwright-core";
import { certificateProblem } from "./certificate.mjs";
import { untilSettled } from "./settle.mjs";

const [inputPath, outputDir] = process.argv.slice(2);
const input = JSON.parse(await readFile(inputPath, "utf8"));

/** How long a page gets to answer, and then to be complete. */
const NAVIGATION_MS = 30_000;
/** How long the rest of a page's work is waited for once it is complete. */
const SETTLE_MS = 4_000;
const SCROLL_MS = 4_000;
const IMAGES_MS = 4_000;
const SCREENSHOT_MS = 20_000;
const READINGS = 3;
const AT_ONCE = 3;
const MAX_PROBLEMS = 20;
const MAX_CONSOLE_PROBLEMS = 5;
const MAX_TEXT = 400;
const MAX_URL = 1_000;
const MAX_LINKS = 40;
/** What a page says past this is not read again to tell it from another. */
const MAX_COMPARED_TEXT = 500_000;
/** Past this, a page's picture is cut: nobody reads one further, and it would weigh megabytes. */
const MAX_PICTURE_HEIGHT = 6_000;

const started = Date.now();
const site = new URL(input.origin);
/** The site's own password, given where it asks for one: without it, that question would pass for an answer. */
const signedIn =
  input.credentials === null
    ? {}
    : { httpCredentials: { ...input.credentials, origin: site.origin, send: "unauthorized" } };
const ownHosts = new Set([site.hostname, ...input.ownHosts]);

const cut = (text, length = MAX_TEXT) => {
  const whole = String(text).trim();
  return whole.length > length ? `${whole.slice(0, length)}…` : whole;
};

/** The same for two looks at a page that says the same thing. What it says never leaves this container. */
const fingerprintOf = (title, text) =>
  createHash("sha256")
    .update([title ?? "", ...text.split(/\s+/)].join(" "))
    .digest("base64url")
    .slice(0, 22);

const firstLine = (text) => String(text).split("\n")[0] ?? "";

const isOwn = (address) => {
  try {
    return ownHosts.has(new URL(address).hostname);
  } catch {
    return false;
  }
};

/** What was wrong with a page, each thing once, with how many times it was seen. */
class Problems {
  #found = new Map();
  #console = 0;

  add(level, code, { detail = null, url = null, status = null } = {}) {
    const key = JSON.stringify([code, detail, url, status]);
    const known = this.#found.get(key);
    if (known !== undefined) {
      known.count += 1;
      return;
    }
    if (code === "console-error") {
      this.#console += 1;
      if (this.#console > MAX_CONSOLE_PROBLEMS) {
        return;
      }
    }
    this.#found.set(key, {
      level,
      code,
      detail: detail === null ? null : cut(detail),
      url: url === null ? null : cut(url, MAX_URL),
      status,
      count: 1,
    });
  }

  has(code, url = null) {
    return [...this.#found.values()].some((one) => one.code === code && one.url === url);
  }

  /** Said once, whatever noticed it first: the tab itself, or what was waiting for it. */
  crashed() {
    if (!this.has("crashed")) {
      this.add("error", "crashed");
    }
  }

  /** Errors first: they are what the page failed for. */
  list() {
    const all = [...this.#found.values()];
    return [
      ...all.filter((one) => one.level === "error"),
      ...all.filter((one) => one.level !== "error"),
    ].slice(0, MAX_PROBLEMS);
  }
}

/** The address a script error comes from, when its stack names one. */
function sourceOf(error) {
  const match = /\bhttps?:\/\/[^\s)]+/.exec(String(error?.stack ?? ""));
  return match === null ? null : match[0].replace(/:\d+(?::\d+)?$/, "");
}

/** Whether the browser lost the page's tab, as it does when a page needs more memory than there is. */
const isCrash = (error) => /\b(?:page|target) crashed\b/i.test(String(error?.message ?? error));

/** Listens to a page before it opens, so that nothing it says is missed. */
function watch(page, problems) {
  page.on("crash", () => problems.crashed());
  page.on("pageerror", (error) => {
    const source = sourceOf(error);
    const message = firstLine(error?.message ?? error);
    problems.add(source === null || isOwn(source) ? "error" : "warning", "script-error", {
      detail: message === "" ? "Unknown error" : message,
      url: source,
    });
  });
  page.on("console", (message) => {
    // The browser repeats there what the requests already say.
    if (message.type() === "error" && !message.text().startsWith("Failed to load resource")) {
      problems.add("warning", "console-error", { detail: firstLine(message.text()) });
    }
  });
  page.on("requestfailed", (request) => {
    const reason = request.failure()?.errorText ?? "";
    // A request the page itself gave up on, as it does when it moves on or starts a download.
    if (request.isNavigationRequest() || reason === "" || /ERR_ABORTED|ERR_BLOCKED_BY/.test(reason)) {
      return;
    }
    problems.add(levelOf(request), "request-failed", {
      detail: reason.replace(/^net::/, ""),
      url: request.url(),
    });
  });
  page.on("response", (response) => {
    const status = response.status();
    const request = response.request();
    if (status < 400 || (request.isNavigationRequest() && request.frame() === page.mainFrame())) {
      return;
    }
    // A visitor who is not signed in is told so: that is an answer, not a fault.
    if (status === 401 && ["fetch", "xhr"].includes(request.resourceType())) {
      return;
    }
    problems.add(levelOf(request), "request-status", { status, url: request.url() });
  });
  page.on("dialog", (dialog) => {
    dialog.dismiss().catch(() => undefined);
  });
}

/** A site without one of its own scripts or style sheets is broken. The rest is worth knowing. */
const levelOf = (request) =>
  isOwn(request.url()) && ["script", "stylesheet"].includes(request.resourceType()) ? "error" : "warning";

/** What a page shows, read once it is complete. Runs in the page. */
function readPage(mostText) {
  const root = document.documentElement;
  const isShown = (element) => {
    const box = element.getBoundingClientRect();
    return box.width > 1 && box.height > 1;
  };
  const body = document.body;
  // biome-ignore lint/performance/useDomNodeTextContent: text nobody sees, such as a script's, is not a page's
  const text = (body?.innerText ?? "").trim();
  const words = text === "" ? 0 : text.split(/\s+/).length;
  const hasPicture =
    body !== null &&
    [...body.querySelectorAll("img, svg, canvas, video, iframe, object, embed")].some(isShown);
  const navigation = performance.getEntriesByType("navigation")[0];
  // Where PHP stops, a page that shows its errors ends on what stopped it. An article about one goes on after.
  const lastWords = /\b(?:Fatal|Parse) error: [\s\S]* on line \d+$/.exec(text)?.[0] ?? null;
  return {
    blank: words === 0 && !hasPicture,
    // Without the calls that led there: they can hold what they were given, such as a password.
    phpError: lastWords?.split(/\s+Stack trace:/)[0] ?? null,
    words,
    text: text.slice(0, mostText),
    brokenImages: [...document.images]
      .filter((image) => image.complete && image.naturalWidth === 0 && image.currentSrc !== "")
      .map((image) => image.currentSrc)
      .filter((source) => !source.startsWith("data:"))
      .slice(0, 20),
    overflow: Math.round(root.scrollWidth - root.clientWidth),
    height: Math.max(root.scrollHeight, body?.scrollHeight ?? 0),
    loadMs: navigation?.loadEventEnd > 0 ? Math.round(navigation.loadEventEnd) : null,
  };
}

/** A page that goes elsewhere while it is read can be read once it is there. Null when it never is. */
async function read(page) {
  for (let attempt = 1; ; attempt += 1) {
    const seen = await page.evaluate(readPage, MAX_COMPARED_TEXT).catch(() => null);
    if (seen !== null || attempt === READINGS) {
      return seen;
    }
    await page.waitForLoadState("load", { timeout: SETTLE_MS }).catch(() => undefined);
  }
}

/** The other pages this one links to, as paths. Runs in the page. */
function readLinks() {
  const found = [];
  for (const link of document.querySelectorAll("a[href]")) {
    const url = new URL(link.href, location.href);
    const isPage = !/\.[a-z0-9]{1,5}$/i.test(url.pathname) || /\.(?:html?|php)$/i.test(url.pathname);
    const leaves = /log-?out|sign-?out|deconnexion|d%C3%A9connexion/i.test(url.pathname);
    if (url.origin === location.origin && isPage && !leaves && !link.hasAttribute("download")) {
      found.push(url.pathname);
    }
  }
  return [...new Set(found)];
}

/** Goes down the page as a reader does, so that what only loads on sight is loaded. Runs in the page. */
async function scrollThrough(limit) {
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const end = performance.now() + limit;
  const step = Math.max(innerHeight * 0.8, 200);
  for (let y = 0; y < document.documentElement.scrollHeight && performance.now() < end; y += step) {
    scrollTo({ top: y, behavior: "instant" });
    await pause(60);
  }
  scrollTo({ top: 0, behavior: "instant" });
}

/** Waits for the images under way. Runs in the page. */
async function imagesDone(limit) {
  const waiting = [...document.images]
    .filter((image) => !image.complete && image.loading !== "lazy")
    .map(
      (image) =>
        new Promise((resolve) => {
          image.addEventListener("load", resolve, { once: true });
          image.addEventListener("error", resolve, { once: true });
        }),
    );
  await Promise.race([Promise.all(waiting), new Promise((resolve) => setTimeout(resolve, limit))]);
}

const agent = (device, version) => {
  const system = device === "phone" ? "Linux; Android 14; Pixel 7" : "X11; Linux x86_64";
  const mobile = device === "phone" ? " Mobile" : "";
  return `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version}${mobile} Safari/537.36 OpsifierTests/1.0`;
};

const screens = {
  desktop: { viewport: { width: 1366, height: 900 } },
  phone: {
    viewport: devices["Pixel 7"]?.viewport ?? { width: 412, height: 839 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  },
};

/** Why a page did not open, from what the browser said of it. */
function openingProblem(error) {
  const message = String(error?.message ?? error);
  if (/Download is starting/i.test(message)) {
    return ["download", {}];
  }
  if (error?.name === "TimeoutError" || /Timeout \d+ms exceeded/.test(message)) {
    return ["timeout", { detail: String(NAVIGATION_MS / 1000) }];
  }
  return ["unreachable", { detail: /net::(ERR_[A-Z0-9_]+)/.exec(message)?.[1] ?? firstLine(message) }];
}

async function picture(page, height, name) {
  const { width } = page.viewportSize();
  const path = join(outputDir, name);
  await page.screenshot({
    path,
    type: "jpeg",
    quality: 70,
    fullPage: true,
    scale: "css",
    animations: "disabled",
    caret: "hide",
    timeout: SCREENSHOT_MS,
    ...(height > MAX_PICTURE_HEIGHT ? { clip: { x: 0, y: 0, width, height: MAX_PICTURE_HEIGHT } } : {}),
  });
  return name;
}

async function visit(browser, { path, device, index }) {
  const problems = new Problems();
  const outcome = {
    path,
    device,
    url: null,
    title: null,
    httpStatus: null,
    words: null,
    fingerprint: null,
    durationMs: null,
    problems: [],
    screenshot: null,
    links: [],
  };
  const context = await browser.newContext({
    ...screens[device],
    userAgent: agent(device, browser.version()),
    ignoreHTTPSErrors: true,
    acceptDownloads: false,
    serviceWorkers: "block",
    ...signedIn,
  });
  try {
    await context.addCookies(input.cookies);
    // Service workers are blocked. The browser would answer a page that registers one with nothing, an error for a
    // page that looks at what it registered: the answer never comes instead, as on a slow network.
    await context.addInitScript(() => {
      if (navigator.serviceWorker) {
        navigator.serviceWorker.register = () => new Promise(() => {});
      }
    });
    const page = await context.newPage();
    watch(page, problems);
    const opened = Date.now();
    const remaining = () => Math.max(NAVIGATION_MS - (Date.now() - opened), 1);
    let response;
    try {
      response = await page.goto(new URL(path, site).href, { waitUntil: "commit", timeout: NAVIGATION_MS });
    } catch (error) {
      if (!browser.isConnected()) {
        throw error;
      }
      if (isCrash(error)) {
        problems.crashed();
      } else {
        const [code, more] = openingProblem(error);
        problems.add("error", code, more);
      }
      outcome.durationMs = Date.now() - opened;
      return outcome;
    }
    outcome.httpStatus = response?.status() ?? null;
    const failure = await page.waitForLoadState("load", { timeout: remaining() }).then(
      () => null,
      (error) => error,
    );
    outcome.durationMs = Date.now() - opened;
    if (failure !== null && isCrash(failure)) {
      problems.crashed();
    }
    if (problems.has("crashed")) {
      return outcome;
    }
    if (failure !== null) {
      problems.add("warning", "slow-load", { detail: String(NAVIGATION_MS / 1000) });
    }
    if (outcome.httpStatus !== null && outcome.httpStatus >= 400) {
      problems.add("error", "http-status", { status: outcome.httpStatus });
    }
    await page.waitForLoadState("networkidle", { timeout: SETTLE_MS }).catch(() => undefined);
    await page.evaluate(scrollThrough, SCROLL_MS).catch(() => undefined);
    await page.evaluate(imagesDone, IMAGES_MS).catch(() => undefined);

    outcome.url = cut(page.url(), MAX_URL);
    if (!isOwn(page.url())) {
      problems.add("warning", "left-site", { url: page.url() });
    }
    outcome.title = cut(await page.title().catch(() => "")) || null;
    const seen = await read(page);
    if (seen !== null) {
      outcome.words = seen.words;
      outcome.fingerprint = fingerprintOf(outcome.title, seen.text);
      outcome.durationMs = seen.loadMs ?? outcome.durationMs;
      if (seen.blank && (outcome.httpStatus ?? 200) < 400) {
        problems.add("error", "blank");
      }
      // The answer says that all is well, and visitors read an error.
      if (seen.phpError !== null && (outcome.httpStatus ?? 200) < 400) {
        problems.add("error", "script-error", { detail: seen.phpError });
      }
      for (const url of seen.brokenImages) {
        if (!problems.has("request-status", url) && !problems.has("request-failed", url)) {
          problems.add("warning", "broken-image", { url });
        }
      }
      if (device === "phone" && seen.overflow > 8) {
        problems.add("warning", "wide-page", { detail: String(seen.overflow) });
      }
    }
    if (index === 0) {
      outcome.links = (await page.evaluate(readLinks).catch(() => [])).slice(0, MAX_LINKS);
    }
    const name = `page-${index + 1}.jpg`;
    outcome.screenshot = await picture(page, seen?.height ?? 0, name).catch((error) => {
      console.log(`No picture of ${path}: ${firstLine(error?.message ?? error)}`);
      return null;
    });
    if (!browser.isConnected()) {
      // Whatever was seen of this page, the browser did not see it to the end.
      throw new Error("The browser closed while a page was open.");
    }
    return outcome;
  } finally {
    outcome.problems = problems.list();
    await context.close().catch(() => undefined);
  }
}

/** Gives a site that was just deployed the time to answer, so that its pages are judged and not its start. */
async function waitForSite(browser) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, ...signedIn });
  const until = Date.now() + input.settleMs;
  const untilAnswered = (address, options) => {
    const ask = () =>
      context.request.get(new URL(address, site).href, { timeout: 5_000, maxRedirects: 0 }).then(
        (response) => response.status(),
        () => null,
      );
    return untilSettled(ask, until - Date.now(), options);
  };
  try {
    await context.addCookies(input.cookies);
    await untilAnswered(input.paths[0], {
      onWait: () => console.log("Waiting for the site to answer, now that it is deployed."),
    });
    for (const address of input.awaited) {
      await untilAnswered(address, {
        // A program that says there is nothing there for such a request is ready to say so.
        missingMs: 0,
        onWait: () => console.log(`Waiting for something to answer at ${new URL(address, site).pathname}.`),
      });
    }
  } finally {
    await context.close().catch(() => undefined);
  }
}

const visits = input.paths.flatMap((path) => input.devices.map((device) => ({ path, device })));
const results = { version: 1, notes: [], links: [], pages: [], problem: null };
let saving = Promise.resolve();

/** After each page, so that a check cut short still says what it saw. */
function save() {
  saving = saving.then(async () => {
    const path = join(outputDir, "results.json");
    const pages = results.pages.filter((page) => page !== undefined);
    await writeFile(`${path}.tmp`, JSON.stringify({ ...results, pages }));
    await rename(`${path}.tmp`, path);
  });
  return saving;
}

const describe = (outcome) => {
  const failed = outcome.problems.some((problem) => problem.level === "error");
  const answer = outcome.httpStatus === null ? "no answer" : `${outcome.httpStatus}`;
  const worst = outcome.problems[0];
  const why =
    worst === undefined
      ? ""
      : `: ${[worst.code, worst.detail ?? worst.status ?? worst.url].filter(Boolean).join(" ")}`;
  return `${failed ? "✗" : "✓"} ${outcome.path} (${outcome.device}) ${answer} in ${outcome.durationMs ?? 0} ms${why}`;
};

async function main() {
  const browser = await chromium.launch({ args: ["--disable-dev-shm-usage"] });
  await waitForSite(browser);

  // The check itself goes on either way. What visitors are shown may come from another server than this one.
  const certificate = input.certificateElsewhere ? null : await certificateProblem(site, input.address);
  if (certificate !== null) {
    results.notes.push({ code: "certificate", detail: cut(certificate) });
    console.log(`The certificate of ${site.hostname} is not one a browser trusts: ${certificate}.`);
  }

  console.log(
    `Chromium ${browser.version()}, ${visits.length} ${visits.length === 1 ? "page" : "pages"} to open on ${site.origin}.`,
  );
  let next = 0;
  const work = async () => {
    while (next < visits.length) {
      const index = next;
      next += 1;
      if (Date.now() - started > input.budgetMs) {
        results.notes.push({ code: "out-of-time", detail: String(visits.length - index) });
        next = visits.length;
        break;
      }
      const { links, ...outcome } = await visit(browser, { ...visits[index], index });
      results.pages[index] = outcome;
      if (links.length > 0) {
        results.links = links.filter((path) => !input.paths.includes(path));
      }
      console.log(describe(outcome));
      await save();
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, visits.length) }, work));
  await browser.close();
  await save();
}

/** The one line of a browser's last words that says why: its own error, under Playwright's. */
function reasonOf(error) {
  const message = String(error?.message ?? error);
  return cut(/\[err\]\s*(.+)/.exec(message)?.[1] ?? firstLine(message));
}

try {
  await main();
} catch (error) {
  // What stops the check is part of what it found, with the pages it had time to see.
  console.log(String(error?.message ?? error));
  results.problem = reasonOf(error);
  await save();
  process.exit(1);
}
