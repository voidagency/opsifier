/** What a ready-made check holds to be true of a site, a point at a time, and what was seen of each. */
import { chromium } from "playwright-core";
import { certificateProblem } from "./certificate.mjs";
import { cut, reasonOf, resultsIn, waitForSite } from "./visitor.mjs";

const MAX_SEEN = 30;
const MAX_LINE = 600;

export class Points {
  #points = [];
  #notes = [];
  #problem = null;
  #pictures = 0;
  #save;

  constructor(outputDir) {
    this.#save = resultsIn(outputDir, () => ({
      version: 1,
      problem: this.#problem,
      notes: this.#notes,
      points: this.#points,
    }));
  }

  /**
   * `outcome` is `passed`, `warned`, `failed`, `skipped` for what does not apply there, or `undone` for what could
   * not be seen, which is never taken for good.
   */
  async say(code, device, outcome, { page = null, reason = null, seen = [], pictures = [] } = {}) {
    const lines = [...new Set(seen.map((line) => cut(line, MAX_LINE)))];
    this.#points.push({
      code,
      device,
      page,
      outcome,
      reason,
      seen: lines.slice(0, MAX_SEEN),
      more: Math.max(0, lines.length - MAX_SEEN),
      pictures: pictures.filter((name) => name !== null),
    });
    const sign = { passed: "✓", warned: "!", failed: "✗", skipped: "-", undone: "?" }[outcome];
    const where = [code, page, device].filter((part) => part !== null).join(" ");
    console.log(`${sign} ${where}${reason === null ? "" : `: ${reason}`}`);
    await this.#save();
  }

  note(code, detail = null) {
    if (!this.#notes.some((one) => one.code === code)) {
      this.#notes.push({ code, detail });
    }
  }

  stoppedBy(problem) {
    this.#problem = problem;
    return this.#save();
  }

  nextPicture() {
    this.#pictures += 1;
    return `test-${this.#pictures}.jpg`;
  }
}

/** Starts a browser, waits for the site, and lets `work` look at it. What stops it is part of what it found. */
export async function runCheck(input, outputDir, first, work) {
  const points = new Points(outputDir);
  const started = Date.now();
  let browser = null;
  try {
    browser = await chromium.launch({
      args: ["--disable-dev-shm-usage"],
      ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    });
    await waitForSite(browser, input, first);
    const site = new URL(input.origin);
    const certificate = input.certificateElsewhere ? null : await certificateProblem(site, input.address);
    if (certificate !== null) {
      points.note("certificate", cut(certificate));
    }
    console.log(`Chromium ${browser.version()}, on ${site.origin}.`);
    await work({ browser, points, isLate: () => Date.now() - started > input.budgetMs });
    await browser.close();
  } catch (error) {
    await points.stoppedBy(reasonOf(error));
    console.log(reasonOf(error));
    await browser?.close().catch(() => undefined);
    process.exitCode = 1;
  }
}
