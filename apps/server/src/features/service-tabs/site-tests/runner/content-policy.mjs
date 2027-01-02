/**
 * Runs inside the test container, never in the panel: opens pages of a site and writes down what its content policy
 * makes the browser refuse. It can hold the site to another policy, or to the one it only reports on, without a word
 * changed on the site: the browser is given the pages with that policy in their headers.
 *
 *   node content-policy.mjs <input.json> <output folder>
 */
import { readFile } from "node:fs/promises";
import { press, waitForChoice } from "./banner.mjs";
import { runCheck } from "./points.mjs";
import { cut, NAVIGATION_MS, newVisitor, ownBy, picture } from "./visitor.mjs";

const [inputPath, outputDir] = process.argv.slice(2);
const input = JSON.parse(await readFile(inputPath, "utf8"));

const site = new URL(input.origin);
const isOwn = ownBy(input);

const QUIET_MS = 4_000;
const LATE_MS = 2_000;
const BANNER_MS = 5_000;
const SCROLL_MS = 5_000;
const ENFORCED = "content-security-policy";
const REPORTED = "content-security-policy-report-only";

/** Tells what the browser refuses, as it does. Runs in every page and frame, before anything of theirs. */
function listen() {
  document.addEventListener("securitypolicyviolation", (event) => {
    window.__opsifierRefused?.({
      directive: event.effectiveDirective || event.violatedDirective,
      blocked: event.blockedURI,
      source: event.sourceFile,
      line: event.lineNumber,
      disposition: event.disposition,
    });
  });
}

/** Goes down the page as a reader does, so that what only loads on sight is loaded. Runs in the page. */
async function scrollThrough(limit) {
  const end = performance.now() + limit;
  const step = Math.max(innerHeight * 0.8, 200);
  for (let y = 0; y < document.documentElement.scrollHeight && performance.now() < end; y += step) {
    scrollTo({ top: y, behavior: "instant" });
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  scrollTo({ top: 0, behavior: "instant" });
}

/** What an attacker would do with a hole in the page: a script written in the middle of it. Runs in the page. */
function slipScript() {
  const script = document.createElement("script");
  script.textContent = "window.__opsifierSlipped = true";
  document.body.append(script);
  script.remove();
  return window.__opsifierSlipped === true;
}

/** What was refused, in a line: the rule, then what it kept out. */
function lineOf({ directive, blocked, source, line }) {
  const where = (() => {
    try {
      const { origin, pathname } = new URL(blocked);
      return origin === "null" ? blocked : `${origin}${pathname}`;
    } catch {
      return blocked === "" ? "inline" : blocked;
    }
  })();
  const isHere = ["inline", "eval", "wasm-eval", "trusted-types-sink"].includes(where);
  return cut(
    `${directive} ${where}${isHere && source ? ` (${new URL(source, site).pathname}${line ? `:${line}` : ""})` : ""}`,
  );
}

async function look(device, { browser, points, isLate }) {
  const context = await newVisitor(browser, input, device);
  let refused = [];
  await context.exposeBinding("__opsifierRefused", ({ frame }, violation) => {
    // A map or a video inside the page has a policy of its own, which is its owner's business.
    if (isOwn(frame.url()) || frame.parentFrame() === null) {
      refused.push(violation);
    }
  });
  await context.addInitScript(listen);
  const isTried = input.policy !== null;
  /** Whether the page that is open was given a policy that the site doesn't hold it to. */
  let isGiven = false;
  if (isTried || input.enforce) {
    await context.route(
      (url) => isOwn(url.href),
      async (route) => {
        const request = route.request();
        if (request.resourceType() !== "document" || request.frame().parentFrame() !== null) {
          await route.fallback();
          return;
        }
        const response = await route.fetch({ maxRedirects: 0 }).catch(() => null);
        if (response === null) {
          await route.fallback();
          return;
        }
        const headers = { ...response.headers() };
        const policy = isTried ? input.policy : headers[REPORTED];
        if (policy !== undefined && /html/.test(headers["content-type"] ?? "")) {
          delete headers[REPORTED];
          // A site can have both: what it holds to already goes on.
          headers[ENFORCED] =
            isTried || headers[ENFORCED] === undefined ? policy : `${headers[ENFORCED]}, ${policy}`;
          isGiven = true;
        }
        await route.fulfill({ response, headers });
      },
    );
  }
  let hasChosen = !input.accept;
  try {
    const page = await context.newPage();
    page.on("dialog", (dialog) => dialog.dismiss().catch(() => undefined));
    /** What the page that is open came with, also when it never ends loading. */
    let response = null;
    page.on("response", (answer) => {
      if (answer.request().isNavigationRequest() && answer.frame() === page.mainFrame()) {
        response = answer;
      }
    });
    for (const path of input.paths) {
      const say = (code, outcome, more) => points.say(code, device, outcome, { page: path, ...more });
      if (isLate()) {
        points.note("out-of-time");
        await say("nothing-refused", "undone", { reason: "out-of-time" });
        continue;
      }
      refused = [];
      response = null;
      isGiven = false;
      try {
        await page.goto(new URL(path, site).href, { waitUntil: "load", timeout: NAVIGATION_MS });
      } catch (error) {
        // Without an answer, the page before it is the one that is still there.
        if (error?.name !== "TimeoutError" || response === null) {
          const why = /net::(ERR_[A-Z0-9_]+)/.exec(String(error?.message))?.[1] ?? "no answer";
          await say("nothing-refused", "undone", { reason: "page-failed", seen: [why] });
          continue;
        }
      }
      if (response === null || response.status() >= 400) {
        await say("nothing-refused", "undone", {
          reason: "page-failed",
          seen: [String(response?.status() ?? "no answer")],
        });
        continue;
      }
      const headers = response.headers();
      const written = await page
        .evaluate(
          () =>
            document.querySelector('meta[http-equiv="Content-Security-Policy" i]')?.getAttribute("content") ??
            null,
        )
        .catch(() => null);
      const held = headers[ENFORCED] ?? written;
      const policy = held ?? headers[REPORTED] ?? null;
      const [outcome, reason] =
        policy === null
          ? ["failed", "no-policy"]
          : held === null
            ? ["warned", "only-reported"]
            : ["passed", isGiven ? (isTried ? "policy-tried" : "policy-enforced") : null];
      await say("has-a-policy", outcome, { reason, seen: policy === null ? [] : [policy] });
      if (policy === null) {
        await say("nothing-refused", "skipped", { reason: "no-policy" });
        continue;
      }
      await page.waitForLoadState("networkidle", { timeout: QUIET_MS }).catch(() => undefined);
      if (!hasChosen) {
        const { accept } = await waitForChoice(page, { accept: input.acceptButton }, BANNER_MS);
        if (accept !== null) {
          hasChosen = true;
          await press(accept);
          await page.waitForTimeout(LATE_MS);
        }
      }
      await page.evaluate(scrollThrough, SCROLL_MS).catch(() => undefined);
      await page.waitForLoadState("networkidle", { timeout: QUIET_MS }).catch(() => undefined);
      await page.waitForTimeout(LATE_MS);
      const found = refused;
      refused = [];
      const enforced = [
        ...new Set(found.filter(({ disposition }) => disposition !== "report").map(lineOf)),
      ].sort();
      const reported = [
        ...new Set(found.filter(({ disposition }) => disposition === "report").map(lineOf)),
      ].sort();
      const shot = await picture(page, outputDir, points.nextPicture(), { whole: false });
      await say(
        "nothing-refused",
        enforced.length > 0 ? "failed" : reported.length > 0 ? "warned" : "passed",
        {
          reason: enforced.length === 0 && reported.length > 0 ? "would-be-refused" : null,
          seen: enforced.length > 0 ? enforced : reported,
          pictures: [shot],
        },
      );
      // Nothing refused proves nothing of a policy that refuses nothing: here is what it has to keep out.
      const gotIn = await page.evaluate(slipScript).catch(() => null);
      await say("refuses-a-slipped-script", gotIn === null ? "undone" : gotIn ? "warned" : "passed", {
        reason: gotIn ? (held === null ? "only-reported" : "inline-allowed") : null,
      });
    }
  } finally {
    await context.close().catch(() => undefined);
  }
}

await runCheck(input, outputDir, input.paths[0], async (tools) => {
  await Promise.all(input.devices.map((device) => look(device, tools)));
});
