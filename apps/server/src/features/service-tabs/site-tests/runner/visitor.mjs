/** What the checks of a site share: how a visitor's browser is set up, and how what it saw is written down. */
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { devices } from "playwright-core";
import { untilSettled } from "./settle.mjs";

/** How long a page gets to answer, and then to be complete. */
export const NAVIGATION_MS = 30_000;
const SCREENSHOT_MS = 20_000;
const MAX_TEXT = 400;

export const cut = (text, length = MAX_TEXT) => {
  const whole = String(text).trim();
  return whole.length > length ? `${whole.slice(0, length)}…` : whole;
};

export const firstLine = (text) => String(text).split("\n")[0] ?? "";

/** Whether an address is one of the site's own. */
export const ownBy = (input) => {
  const hosts = new Set([new URL(input.origin).hostname, ...input.ownHosts]);
  return (address) => {
    try {
      return hosts.has(new URL(address).hostname);
    } catch {
      return false;
    }
  };
};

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

/** The site's own password, given where it asks for one: without it, that question would pass for an answer. */
const signedIn = ({ credentials, origin }) =>
  credentials === null
    ? {}
    : { httpCredentials: { ...credentials, origin: new URL(origin).origin, send: "unauthorized" } };

/** A visitor who was never there before, on a computer or on a phone. */
export async function newVisitor(browser, input, device) {
  const context = await browser.newContext({
    ...screens[device],
    userAgent: agent(device, browser.version()),
    ignoreHTTPSErrors: true,
    acceptDownloads: false,
    serviceWorkers: "block",
    ...signedIn(input),
  });
  await context.addCookies(input.cookies);
  // Service workers are blocked. The browser would answer a page that registers one with nothing, an error for a
  // page that looks at what it registered: the answer never comes instead, as on a slow network.
  await context.addInitScript(() => {
    if (navigator.serviceWorker) {
      navigator.serviceWorker.register = () => new Promise(() => {});
    }
  });
  return context;
}

/** Gives a site that was just deployed the time to answer, so that its pages are judged and not its start. */
export async function waitForSite(browser, input, first) {
  const site = new URL(input.origin);
  const context = await browser.newContext({ ignoreHTTPSErrors: true, ...signedIn(input) });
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
    await untilAnswered(first, {
      onWait: () => console.log("Waiting for the site to answer, now that it is deployed."),
    });
    for (const address of input.awaited ?? []) {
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

/** Takes a picture of a page, as it is on the screen or as a whole. Null when the browser can't. */
export async function picture(page, outputDir, name, { clip = null, whole = true } = {}) {
  try {
    await page.screenshot({
      path: join(outputDir, name),
      type: "jpeg",
      quality: 70,
      fullPage: whole,
      scale: "css",
      animations: "disabled",
      caret: "hide",
      timeout: SCREENSHOT_MS,
      ...(clip === null ? {} : { clip }),
    });
    return name;
  } catch (error) {
    console.log(`No picture of ${new URL(page.url()).pathname}: ${firstLine(error?.message ?? error)}`);
    return null;
  }
}

/** Writes the results after each thing that was seen, so that a check cut short still says what it saw. */
export function resultsIn(outputDir, results) {
  let saving = Promise.resolve();
  return () => {
    saving = saving.then(async () => {
      const path = join(outputDir, "results.json");
      await writeFile(`${path}.tmp`, JSON.stringify(results()));
      await rename(`${path}.tmp`, path);
    });
    return saving;
  };
}

/** The one line of a browser's last words that says why: its own error, under Playwright's. */
export function reasonOf(error) {
  const message = String(error?.message ?? error);
  return cut(/\[err\]\s*(.+)/.exec(message)?.[1] ?? firstLine(message));
}
