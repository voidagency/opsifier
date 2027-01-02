import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PLAYWRIGHT_VERSION } from "@opsifier/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The program that runs a suite is tried here with the Playwright it gets in its container, and with no browser: what
 * is in question is which files Playwright takes, and only Playwright can say.
 */
const RUNNER = fileURLToPath(new URL("./runner/suite.mjs", import.meta.url));
const PLAYWRIGHT = dirname(createRequire(import.meta.url).resolve("@playwright/test/package.json"));
/** Playwright is started twice for each run, and a busy machine takes its time over it. */
const PATIENCE_MS = 120_000;

const FILES: Record<string, string> = {
  "package.json": '{ "type": "module" }',
  "playwright.config.js": "export default {};",
  "signed-in.config.js": `export default {
    projects: [{ name: "setup", testMatch: /\\.setup\\.js$/ }, { name: "shop", dependencies: ["setup"] }],
  };`,
  "account.setup.js": 'import { test } from "@playwright/test"; test("makes an account", () => {});',
  "home.spec.js":
    'import { test } from "@playwright/test"; test("reads", () => {}); test("looks", () => {});',
  "pay.spec.js": 'import { test } from "@playwright/test"; test("writes", () => {});',
  "more/home.spec.js": 'import { test } from "@playwright/test"; test("reads more", () => {});',
  "[slug].spec.js": 'import { test } from "@playwright/test"; test("reads any", () => {});',
};
const EVERY_FILE = ["[slug].spec.js", "home.spec.js", "more/home.spec.js", "pay.spec.js"];

let root: string;
let suite: string;
let count = 0;

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "opsifier-suite-")));
  suite = join(root, "workspace");
  mkdirSync(join(suite, "node_modules", "@playwright"), { recursive: true });
  mkdirSync(join(suite, "more"));
  symlinkSync(PLAYWRIGHT, join(suite, "node_modules", "@playwright", "test"));
  for (const [name, text] of Object.entries(FILES)) {
    await writeFile(join(suite, name), text);
  }
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Ran {
  problem: { code: string; detail: string | null } | null;
  /** The files whose tests were run, each once. Null when none was. */
  files: string[] | null;
  said: string;
}

async function run(more: object): Promise<Ran> {
  count += 1;
  const output = join(root, `output-${count}`);
  mkdirSync(output);
  const input = join(root, `input-${count}.json`);
  await writeFile(
    input,
    JSON.stringify({
      root: suite,
      archive: null,
      folder: ".",
      playwright: DEFAULT_PLAYWRIGHT_VERSION,
      env: { BASE_URL: "http://localhost" },
      projects: [],
      grep: null,
      files: [],
      trace: false,
      workers: 2,
      budgetMs: PATIENCE_MS,
      ...more,
    }),
  );
  const child = spawn(process.execPath, [RUNNER, input, output], { stdio: ["ignore", "pipe", "pipe"] });
  let said = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (text: string) => {
      said += text;
    });
  }
  await new Promise((resolve, reject) => child.on("error", reject).on("close", resolve));
  const read = (name: string) => JSON.parse(readFileSync(join(output, name), "utf8"));
  const tests: { file: string }[] | null = existsSync(join(output, "results.json"))
    ? read("results.json").tests
    : null;
  return {
    problem: read("suite.json").problem,
    files: tests && [...new Set(tests.map(({ file }) => file))].sort(),
    said,
  };
}

describe("the files of a suite that are run", () => {
  it(
    "are all of them, unless some are named",
    async () => {
      expect(await run({ config: "playwright.config.js" })).toMatchObject({
        problem: null,
        files: EVERY_FILE,
      });
      expect(await run({ files: ["pay.spec.js"], config: "playwright.config.js" })).toMatchObject({
        problem: null,
        files: ["pay.spec.js"],
      });
    },
    PATIENCE_MS,
  );

  it(
    "are those whose path matches, or the very one that is named",
    async () => {
      expect((await run({ files: ["more/|pay"] })).files).toEqual(["more/home.spec.js", "pay.spec.js"]);
      // As an expression it would match neither itself nor anything else.
      expect((await run({ files: ["./[slug].spec.js"] })).files).toEqual(["[slug].spec.js"]);
      expect((await run({ files: ["home.spec.js"], grep: "looks" })).files).toEqual(["home.spec.js"]);
    },
    PATIENCE_MS,
  );

  it(
    "are none, when one that is named is not there",
    async () => {
      expect(await run({ files: ["absent.spec.js"] })).toMatchObject({
        problem: { code: "no-tests", detail: "absent.spec.js" },
        files: null,
      });
      expect(await run({ files: ["pay.spec.js", "absent.spec.js"] })).toMatchObject({
        problem: { code: "no-tests", detail: "absent.spec.js" },
        files: null,
      });
    },
    PATIENCE_MS,
  );

  it(
    "are never named by an option",
    async () => {
      expect(await run({ files: ["--pass-with-no-tests"] })).toMatchObject({
        problem: { code: "dash-file", detail: "--pass-with-no-tests" },
        files: null,
      });
    },
    PATIENCE_MS,
  );

  it(
    "are no others than those a check was promised, whatever Playwright makes of its filter",
    async () => {
      const only = ["home.spec.js"];
      expect(await run({ files: ["./home.spec.js"], only })).toMatchObject({ problem: null, files: only });
      // No filter at all is what a filter that stopped working comes to.
      expect(await run({ files: [], only })).toMatchObject({
        problem: { code: "other-files", detail: "[slug].spec.js, more/home.spec.js, pay.spec.js" },
        files: null,
      });
      // A project that others depend on runs whole, and no filter holds it back.
      expect(await run({ files: ["./home.spec.js"], only, config: "signed-in.config.js" })).toMatchObject({
        problem: { code: "other-files", detail: "account.setup.js" },
        files: null,
      });
    },
    PATIENCE_MS,
  );
});
