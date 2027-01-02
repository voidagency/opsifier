/**
 * Runs inside the test container, never in the panel: visits a site as somebody who was never there, and looks at
 * what measures them before they choose, once they refuse, and once they accept. It presses those two buttons and no
 * other. What the tools would send is counted, then stopped, so that the site's own figures don't change.
 *
 *   node first-visit.mjs <input.json> <output folder>
 */
import { readFile } from "node:fs/promises";
import { press, waitForChoice, wordsOf } from "./banner.mjs";
import { runCheck } from "./points.mjs";
import { Requests } from "./requests.mjs";
import { trackersBut } from "./trackers.mjs";
import { NAVIGATION_MS, newVisitor, ownBy, picture } from "./visitor.mjs";

const [inputPath, outputDir] = process.argv.slice(2);
const input = JSON.parse(await readFile(inputPath, "utf8"));

const site = new URL(input.origin);
const isOwn = ownBy(input);
const trackers = trackersBut(input.allow);

/** How long the rest of a page's work is waited for once it is complete. */
const QUIET_MS = 4_000;
/** Tools often start a moment after the page, and after a choice. */
const LATE_MS = 2_500;
const BANNER_MS = 6_000;

/** What is said of a page that was not opened for want of time. */
const OUT_OF_TIME = ": out of time";

/** Another name of the same site, such as the one its pictures come from. */
const isBeside = (address) => {
  const name = site.hostname.replace(/^www\./, "");
  const at = new URL(address).hostname;
  return at === name || at.endsWith(`.${name}`);
};

/** A visitor, and what is noted of them. */
async function visitor(browser, device) {
  const context = await newVisitor(browser, input, device);
  const requests = new Requests(trackers, (address) => !isOwn(address) && !isBeside(address));
  await context.route(
    (url) => trackers.of(url.href)?.does === "send",
    (route) => route.abort("blockedbyclient"),
  );
  const page = await context.newPage();
  page.on("dialog", (dialog) => dialog.dismiss().catch(() => undefined));
  context.on("request", (request) => requests.asked(request.url()));
  // Only what came whole counts: a browser can also refuse what it is answered, and then says that it failed.
  context.on("requestfinished", async (request) => {
    const response = await request.response().catch(() => null);
    if (response?.ok()) {
      for (let one = request; one !== null; one = one.redirectedFrom()) {
        requests.came(one.url());
      }
    }
  });
  return { context, page, requests };
}

async function settle(page) {
  await page.waitForLoadState("networkidle", { timeout: QUIET_MS }).catch(() => undefined);
  await page.waitForTimeout(LATE_MS);
}

/** Opens a page of the site. Gives back why it could not, or null. */
async function open(page, path) {
  try {
    const response = await page.goto(new URL(path, site).href, { waitUntil: "load", timeout: NAVIGATION_MS });
    const status = response?.status() ?? 200;
    return status >= 400 ? `${path}: ${status}` : null;
  } catch (error) {
    // A page that never ends loading is there all the same.
    if (error?.name === "TimeoutError" && page.url().startsWith("http")) {
      return null;
    }
    return `${path}: ${/net::(ERR_[A-Z0-9_]+)/.exec(String(error?.message))?.[1] ?? "no answer"}`;
  }
}

/** What the tools keep in this browser, by name. */
async function kept({ context, page }) {
  const found = [];
  for (const { name, domain } of await context.cookies()) {
    const tool = trackers.keeping(name);
    if (tool !== null) {
      found.push(`${tool}: ${name} (${domain.replace(/^\./, "")})`);
    }
  }
  const stored = await page
    .evaluate(() => {
      const names = [];
      for (const store of ["localStorage", "sessionStorage"]) {
        try {
          names.push(...Object.keys(window[store]).map((name) => [store, name]));
        } catch {
          // The page keeps its storage to itself.
        }
      }
      return names;
    })
    .catch(() => []);
  for (const [store, name] of stored) {
    const tool = trackers.keeping(name);
    if (tool !== null) {
      found.push(`${tool}: ${name} (${store})`);
    }
  }
  return [...new Set(found)];
}

/** What is wrong when something was seen, and what it is worth when nothing was. */
function judge(seen, { notLoaded }) {
  if (seen.length > 0) {
    return ["failed", { seen }];
  }
  // A tool that could not load keeps nothing and sends nothing: that says nothing of what it does for a visitor.
  return notLoaded.size > 0 ? ["undone", { reason: "not-loaded", seen: [...notLoaded] }] : ["passed", {}];
}

/** The same for what was sent. Google's tools can say, in what they send, that nobody agreed: it still leaves. */
function judgeSent(period, notLoaded) {
  const [outcome, more] = judge([...period.sent.keys()], { notLoaded });
  const isSaid =
    outcome === "failed" && [...period.sent.values()].every(({ withoutConsent }) => withoutConsent);
  return [outcome, isSaid ? { ...more, reason: "without-consent" } : more];
}

async function look(device, { browser, points, isLate }) {
  const say = (code, outcome, more) => points.say(code, device, outcome, more);
  const words = { accept: input.accept, refuse: input.refuse };

  // Somebody who has not chosen yet, on each page, and who then refuses.
  const first = await visitor(browser, device);
  let refusing = null;
  let before;
  try {
    const failures = [];
    const keptBefore = new Set();
    for (const path of input.paths) {
      if (isLate()) {
        points.note("out-of-time");
      }
      const failure = isLate() ? `${path}${OUT_OF_TIME}` : await open(first.page, path);
      if (failure !== null) {
        failures.push(failure);
        continue;
      }
      await settle(first.page);
      for (const one of await kept(first)) {
        keptBefore.add(one);
      }
    }
    if (failures.length > 0) {
      const isOnlyLate = failures.every((failure) => failure.endsWith(OUT_OF_TIME));
      await say("pages-open", "undone", {
        reason: isOnlyLate ? "out-of-time" : "page-failed",
        seen: failures,
      });
      if (failures.length === input.paths.length) {
        return;
      }
    }
    before = first.requests.now;
    await say("nothing-kept-before", ...judge([...keptBefore], before));
    await say("nothing-sent-before", ...judgeSent(before, before.notLoaded));
    const tools = [...before.loaded].filter(([, { manager }]) => !manager).map(([line]) => line);
    const managers = [...before.loaded].filter(([, { manager }]) => manager).map(([line]) => line);
    await say(
      "no-tool-before",
      tools.length > 0 ? "failed" : managers.length > 0 ? "warned" : "passed",
      tools.length > 0
        ? { seen: [...tools, ...managers] }
        : managers.length > 0
          ? { reason: "only-manager", seen: managers }
          : {},
    );
    const others = [...before.elsewhere].filter((host) => !before.toolHosts.has(host)).sort();
    await say("no-other-site-before", others.length > 0 ? "warned" : "passed", { seen: others });

    const failure = await open(first.page, input.paths[0]);
    refusing =
      failure === null ? await waitForChoice(first.page, words, BANNER_MS) : { accept: null, refuse: null };
    const shot = await picture(first.page, outputDir, points.nextPicture(), { whole: false });
    const seen = [];
    for (const button of [refusing.accept, refusing.refuse]) {
      if (button !== null) {
        seen.push(await wordsOf(button));
      }
    }
    const measures = before.sent.size + before.loaded.size + keptBefore.size > 0;
    if (refusing.accept === null && refusing.refuse === null) {
      await say("asked", measures ? "failed" : "skipped", { reason: "no-banner", pictures: [shot] });
    } else {
      await say("asked", "passed", { seen, pictures: [shot] });
      await say("can-refuse", refusing.refuse === null ? "failed" : "passed", {
        reason: refusing.refuse === null ? "no-refusal" : null,
        seen,
      });
    }
    if (refusing.refuse !== null) {
      await press(refusing.refuse);
      await first.page.waitForTimeout(LATE_MS);
      first.requests.begin();
      let opened = 0;
      for (const path of input.paths) {
        if (isLate()) {
          points.note("out-of-time");
          break;
        }
        if ((await open(first.page, path)) === null) {
          opened += 1;
          await settle(first.page);
        }
      }
      if (opened === 0) {
        for (const code of ["nothing-kept-refused", "nothing-sent-refused", "refusal-remembered"]) {
          await say(code, "undone", { reason: "page-failed" });
        }
        return;
      }
      const after = first.requests.now;
      // What was there before the choice was said already: what matters here is what goes on.
      const still = await kept(first);
      const withWhatCameBefore = { notLoaded: new Set([...before.notLoaded, ...after.notLoaded]) };
      await say("nothing-kept-refused", ...judge(still, withWhatCameBefore));
      await say("nothing-sent-refused", ...judgeSent(after, withWhatCameBefore.notLoaded));
      const again = await waitForChoice(first.page, words, 1_500);
      const back = again.accept !== null && again.refuse !== null;
      await say("refusal-remembered", back ? "failed" : "passed", {
        reason: back ? "asked-again" : null,
        pictures: [
          back ? await picture(first.page, outputDir, points.nextPicture(), { whole: false }) : null,
        ],
      });
    }
  } finally {
    await first.context.close().catch(() => undefined);
  }

  if (refusing?.accept == null) {
    return;
  }
  // Somebody else, who accepts.
  const second = await visitor(browser, device);
  try {
    const failure = await open(second.page, input.paths[0]);
    if (failure !== null) {
      await say("measures-accepted", "undone", { reason: "page-failed", seen: [failure] });
      return;
    }
    const { accept } = await waitForChoice(second.page, words, BANNER_MS);
    if (accept === null) {
      await say("measures-accepted", "undone", { reason: "no-banner" });
      return;
    }
    await settle(second.page);
    second.requests.begin();
    await press(accept);
    await settle(second.page);
    await open(second.page, input.paths[0]);
    await settle(second.page);
    const { sent, loaded, notLoaded } = second.requests.now;
    const started = [...sent.keys()];
    const tools = [...loaded].filter(([, { manager, hasCome }]) => !manager && hasCome).map(([line]) => line);
    if (started.length > 0 || tools.length > 0) {
      await say("measures-accepted", "passed", { seen: [...started, ...tools] });
    } else if (notLoaded.size > 0) {
      await say("measures-accepted", "undone", { reason: "not-loaded", seen: [...notLoaded] });
    } else if (loaded.size > 0 || before.sent.size + before.loaded.size > 0) {
      await say("measures-accepted", "failed", { reason: "nothing-after" });
    } else {
      await say("measures-accepted", "skipped", { reason: "no-tool" });
    }
  } finally {
    await second.context.close().catch(() => undefined);
  }
}

await runCheck(input, outputDir, input.paths[0], async (tools) => {
  await Promise.all(input.devices.map((device) => look(device, tools)));
});
