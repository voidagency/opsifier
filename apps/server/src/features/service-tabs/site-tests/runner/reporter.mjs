/**
 * The reporter a project's Playwright suite runs with, in the test container: writes what became of each
 * test to one file the panel reads, and keeps the pictures beside it. With OPSIFIER_REPORT_MODE=list it
 * only says which files would run, which projects the suite has and the browser each one asks for.
 */
import { copyFileSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { stripVTControlCharacters } from "node:util";

const outputDir = process.env.OPSIFIER_REPORT_DIR ?? ".";
const listing = process.env.OPSIFIER_REPORT_MODE === "list";

/** Tests described one by one. The counts cover every one of them, however many there are. */
const MAX_TESTS = 500;
const MAX_ERROR = 4_000;
const MAX_TITLE = 400;
const MAX_ERRORS = 20;
const MAX_PICTURES = 120;
const MAX_PICTURES_EACH = 3;
const MAX_PICTURE_BYTES = 8 * 1024 * 1024;
const SAVE_EVERY_MS = 1_000;

const EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

const cut = (text, length) => (text.length > length ? `${text.slice(0, length)}…` : text);

const plain = (text) => stripVTControlCharacters(String(text ?? "")).trim();

/** Keeps how its first line is set in: the marks of an excerpt of code point at columns. */
const plainBlock = (text) => stripVTControlCharacters(String(text ?? "")).replace(/^\n+|\s+$/g, "");

function explain(error) {
  const parts = [plain(error.message ?? error.value ?? error.stack ?? "Unknown error")];
  if (error.snippet !== undefined) {
    parts.push(plainBlock(error.snippet));
  }
  return cut(parts.filter((part) => part !== "").join("\n\n"), MAX_ERROR);
}

function save(name, content) {
  const path = join(outputDir, name);
  writeFileSync(`${path}.tmp`, JSON.stringify(content));
  renameSync(`${path}.tmp`, path);
}

const STATUS = { expected: "passed", unexpected: "failed", flaky: "flaky", skipped: "skipped" };
const MARKS = { passed: "✓", failed: "✗", flaky: "~", skipped: "-" };
/** What failed is described first when there is not room for every test. */
const ORDER = { failed: 0, flaky: 1, passed: 2, skipped: 3 };

export default class OpsifierReporter {
  #tests = new Map();
  #errors = [];
  #pictures = 0;
  #savedAt = 0;
  #total = 0;

  printsToStdio() {
    return true;
  }

  onBegin(config, suite) {
    const projects = suite.suites.map((one) => {
      const { name, use } = one.project();
      return {
        name,
        browser: use.browserName ?? use.defaultBrowserType ?? "chromium",
        channel: use.channel ?? null,
        tests: one.allTests().length,
      };
    });
    if (listing) {
      const files = suite.suites.flatMap((one) => one.suites.map(({ location }) => location.file));
      save("list.json", {
        version: config.version,
        workers: config.workers,
        projects,
        files: [...new Set(files)].map((file) => relative(process.cwd(), file)).sort(),
      });
      return;
    }
    this.#total = suite.allTests().length;
    console.log(`${this.#total} ${this.#total === 1 ? "test" : "tests"}, ${config.workers} at once.`);
  }

  onTestEnd(test, result) {
    if (listing) {
      return;
    }
    const known = this.#tests.get(test.id);
    const [, project = "", , ...titles] = test.titlePath();
    const status = STATUS[test.outcome()] ?? "failed";
    const entry = {
      title: cut(plain(titles.join(" › ")), MAX_TITLE),
      project: cut(plain(project), 120),
      file: cut(relative(process.cwd(), test.location.file), MAX_TITLE),
      line: test.location.line,
      status,
      durationMs: Math.round(result.duration),
      retries: result.retry,
      // A test that passed in the end keeps what its first attempt failed for.
      errors: result.errors.length > 0 ? result.errors.slice(0, 3).map(explain) : (known?.errors ?? []),
      pictures: known?.pictures ?? [],
    };
    const pictures = this.#keepPictures(result.attachments);
    if (pictures.length > 0) {
      entry.pictures = pictures;
    }
    this.#tests.set(test.id, entry);
    const where = entry.project === "" ? "" : `[${entry.project}] `;
    const again = result.retry > 0 ? `, attempt ${result.retry + 1}` : "";
    const mark =
      result.status === "skipped"
        ? MARKS.skipped
        : result.status === test.expectedStatus
          ? MARKS.passed
          : MARKS.failed;
    console.log(`${mark} ${where}${entry.title} (${entry.durationMs} ms${again})`);
    for (const error of mark === MARKS.failed ? result.errors.slice(0, 1).map(explain) : []) {
      console.log(
        error
          .split("\n")
          .map((line) => `    ${line}`)
          .join("\n"),
      );
    }
    this.#saveSoon();
  }

  onError(error) {
    const text = explain(error);
    if (this.#errors.length < MAX_ERRORS && !this.#errors.includes(text)) {
      this.#errors.push(text);
    }
    console.log(text);
    if (listing) {
      save("list-errors.json", { errors: this.#errors });
    }
  }

  onEnd({ status }) {
    if (!listing) {
      this.#save(status);
    }
  }

  /** Copied as they come: Playwright empties its own folder for a test that passes in the end. */
  #keepPictures(attachments) {
    const kept = [];
    for (const { name, contentType, path, body } of attachments) {
      const extension = EXTENSIONS[contentType];
      if (extension === undefined || kept.length >= MAX_PICTURES_EACH || this.#pictures >= MAX_PICTURES) {
        continue;
      }
      const file = `test-${this.#pictures + 1}.${extension}`;
      try {
        if (body !== undefined) {
          if (body.length > MAX_PICTURE_BYTES) {
            continue;
          }
          writeFileSync(join(outputDir, file), body);
        } else if (path !== undefined && statSync(path).size <= MAX_PICTURE_BYTES) {
          copyFileSync(path, join(outputDir, file));
        } else {
          continue;
        }
      } catch {
        continue;
      }
      this.#pictures += 1;
      kept.push({ file, name: cut(plain(name), 120) });
    }
    return kept;
  }

  /** So that a run cut short still says what its tests gave until then. */
  #saveSoon() {
    if (Date.now() - this.#savedAt >= SAVE_EVERY_MS) {
      this.#save(null);
    }
  }

  #save(status) {
    this.#savedAt = Date.now();
    const all = [...this.#tests.values()];
    const counts = { passed: 0, failed: 0, flaky: 0, skipped: 0 };
    for (const test of all) {
      counts[test.status] += 1;
    }
    const described =
      all.length > MAX_TESTS
        ? [...all].sort((a, b) => ORDER[a.status] - ORDER[b.status]).slice(0, MAX_TESTS)
        : all;
    mkdirSync(outputDir, { recursive: true });
    save("results.json", {
      version: 1,
      status,
      total: this.#total,
      counts,
      tests: described,
      errors: this.#errors,
    });
  }
}
