/**
 * Runs inside the test container, never in the panel: runs a project's own Playwright suite, with the
 * reporter beside this file, and packs the report. What the suite is, and where its results go, comes in
 * a file only this container is given, since it may hold the passwords a suite signs in with.
 *
 *   node suite.mjs <input.json> <output folder>
 */
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { certificateProblem } from "./certificate.mjs";

const [inputPath, outputDir] = process.argv.slice(2);
const input = JSON.parse(await readFile(inputPath, "utf8"));
const reporter = join(dirname(process.argv[1]), "reporter.mjs");

/** The packages a suite gets from the image: one that needs nothing else has nothing to install. */
const PROVIDED = new Set(["@playwright/test", "playwright", "playwright-core", "typescript", "@types/node"]);
const CHROMIUM_CHANNELS = new Set([null, "chromium-headless-shell"]);

class Refusal extends Error {
  constructor(code, detail = null) {
    super(detail ?? code);
    this.code = code;
    this.detail = detail;
  }
}

const exists = (path) => existsSync(path);

const readJson = async (path) => {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
};

/** Runs a program to its end, its output on this one's, and keeps the last lines for an error message. */
function run(command, args, { cwd, env = {}, quiet = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let tail = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => {
        tail = (tail + chunk.toString("utf8")).slice(-4_000);
        if (!quiet) {
          process.stdout.write(chunk);
        }
      });
    }
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, tail: tail.trim() }));
  });
}

/** Where a suite sent for this run alone is unpacked. */
const SENT = "/tmp/suite";

/** Unpacks it, and answers the folder it is in. */
async function unpack(archive) {
  await mkdir(SENT, { recursive: true });
  const { code, tail } = await run(
    "tar",
    [
      "--extract",
      "--gzip",
      `--file=${archive}`,
      `--directory=${SENT}`,
      "--no-same-owner",
      "--no-same-permissions",
    ],
    { quiet: true },
  );
  if (code !== 0) {
    throw new Refusal("unreadable-archive", tail);
  }
  return SENT;
}

/** Installs what a sent suite needs besides Playwright, with none of the packages' own scripts. */
async function install(folder) {
  const manifest = await readJson(join(folder, "package.json"));
  const needed = Object.keys({ ...manifest?.dependencies, ...manifest?.devDependencies }).filter(
    (name) => !PROVIDED.has(name),
  );
  if (needed.length === 0 || exists(join(folder, "node_modules"))) {
    return;
  }
  console.log(
    `Installing the suite's packages: ${needed.slice(0, 12).join(", ")}${needed.length > 12 ? "…" : ""}.`,
  );
  const locked = exists(join(folder, "package-lock.json"));
  const { code, tail } = await run(
    "npm",
    [locked ? "ci" : "install", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"],
    { cwd: folder },
  );
  if (code !== 0) {
    throw new Refusal("install-failed", tail);
  }
}

/** The Playwright a suite would import from its folder: its own, or the image's, at the top of every path. */
async function playwrightOf(folder) {
  const path = createRequire(join(folder, "suite.js")).resolve("@playwright/test/package.json");
  const manifest = await readJson(path);
  return { version: manifest?.version ?? null, cli: join(dirname(path), "cli.js") };
}

/** Says beforehand why every page of an address would be refused: a suite's tests only say that it was. */
async function warnOfCertificate(address) {
  if (!URL.canParse(address)) {
    return;
  }
  const url = new URL(address);
  const problem = await certificateProblem(url);
  if (problem !== null) {
    console.log(
      `The certificate of ${url.hostname} is not one a browser trusts: ${problem}. Tests refuse it, unless their configuration has ignoreHTTPSErrors: true under use.`,
    );
  }
}

const playwright = (cli, args, options) => run(process.execPath, [cli, "test", ...args], options);

/**
 * What Playwright is given for a file. It takes each one for an expression to look for in whole paths. One that is a
 * file of the folder stands for that file and no other, whatever its name is made of, as `[slug].spec.ts`.
 */
function fileFilter(folder, file) {
  // Nothing else keeps it from being read as an option: what comes after `--` is no filter since Playwright 1.61.
  if (file.startsWith("-")) {
    throw new Refusal("dash-file", file);
  }
  const path = join(folder, file);
  return statSync(path, { throwIfNoEntry: false })?.isFile()
    ? `^${path.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}$`
    : file;
}

/** Whether a filter finds one of these paths, read as Playwright reads it: `/this/i`, or `this:12` for a line. */
function findsOne(filter, paths) {
  const text = /^(.*?):\d+(?::\d+)?$/.exec(filter)?.[1] ?? filter;
  const [, inside = text] = /^\/(.*)\/[gi]*$/.exec(text) ?? [];
  const expression = new RegExp(inside, "i");
  return paths.some((path) => expression.test(path));
}

async function main() {
  const root = input.archive === null ? input.root : await unpack(input.archive);
  const folder = input.folder === "." ? root : join(root, input.folder);
  if (!exists(folder)) {
    throw new Refusal("no-folder", input.folder);
  }
  if (input.archive !== null) {
    await install(folder);
  }
  const { version, cli } = await playwrightOf(folder);
  if (version !== input.playwright) {
    throw new Refusal("playwright-version", version);
  }
  const env = {
    ...input.env,
    OPSIFIER_REPORT_DIR: outputDir,
    OPSIFIER_OUTPUT_DIR: join(outputDir, "report", "output"),
    FORCE_COLOR: "0",
  };
  await mkdir(env.OPSIFIER_OUTPUT_DIR, { recursive: true });
  const here = await realpath(folder);
  const filters = input.files.map((file) => fileFilter(here, file));
  // The same for both, so that what runs is what was listed.
  const chosen = [
    ...filters,
    ...(input.config ? [`--config=${input.config}`] : []),
    ...(input.grep === null ? [] : [`--grep=${input.grep}`]),
  ];

  // First which files and projects there are: those this image has no browser for are left out by name.
  const listed = await playwright(
    cli,
    [...chosen, "--list", `--reporter=${reporter}`, ...input.projects.map((name) => `--project=${name}`)],
    {
      cwd: folder,
      env: { ...env, OPSIFIER_REPORT_MODE: "list" },
      quiet: true,
    },
  );
  const list = await readJson(join(outputDir, "list.json"));
  // With a title or a project asked for as well, a file without a test may still be one of the suite's.
  const isNarrowed = input.grep !== null || input.projects.length > 0;
  const found = (list?.projects ?? []).filter((project) => project.tests > 0);
  if (listed.code !== 0 || found.length === 0) {
    const said = (await readJson(join(outputDir, "list-errors.json")))?.errors ?? [];
    // Playwright adds that it found no test to whatever kept it from reading them.
    const errors = said.filter((error) => !/^Error: No tests found/i.test(error));
    throw said.length > 0 && errors.length === 0
      ? new Refusal("no-tests", isNarrowed || input.files.length === 0 ? null : input.files.join(", "))
      : new Refusal("unreadable-suite", errors.join("\n\n") || listed.tail);
  }
  if (!isNarrowed) {
    const paths = list.files.map((file) => join(here, file));
    const absent = input.files.filter((_, index) => !findsOne(filters[index], paths));
    if (absent.length > 0) {
      throw new Refusal("no-tests", absent.join(", "));
    }
  }
  // A check that was promised some files never runs another: neither when a filter lets more through, nor for a
  // project that others depend on, which no filter holds back.
  const others = input.only === undefined ? [] : list.files.filter((file) => !input.only.includes(file));
  if (others.length > 0) {
    throw new Refusal("other-files", others.join(", "));
  }
  const isRunnable = ({ browser, channel }) => browser === "chromium" && CHROMIUM_CHANNELS.has(channel);
  const runnable = found.filter(isRunnable);
  const skipped = found
    .filter((project) => !isRunnable(project))
    .map(({ name, browser, channel }) => ({ name, browser: channel ?? browser }));
  for (const { name, browser } of skipped) {
    console.log(
      `Leaving out ${name === "" ? "the suite" : `the project ${name}`}: it asks for ${browser}, and only Chromium is here.`,
    );
  }
  if (runnable.length === 0) {
    throw new Refusal("no-chromium", skipped.map(({ browser }) => browser).join(", "));
  }

  await warnOfCertificate(input.env.BASE_URL);
  await playwright(
    cli,
    [
      ...chosen,
      `--reporter=${reporter},html`,
      `--output=${join(outputDir, "artefacts")}`,
      `--workers=${Math.max(Math.min(list.workers, input.workers), 1)}`,
      `--global-timeout=${input.budgetMs}`,
      ...(input.trace ? ["--trace=retain-on-failure"] : []),
      // With nothing left out the suite runs as it is, and one without projects has none to name.
      ...(skipped.length === 0 ? input.projects : runnable.map(({ name }) => name)).map(
        (name) => `--project=${name}`,
      ),
    ],
    {
      cwd: folder,
      env: {
        ...env,
        // Its name until Playwright 1.4x, and the one it has had since.
        PLAYWRIGHT_HTML_REPORT: join(outputDir, "report", "html"),
        PLAYWRIGHT_HTML_OUTPUT_DIR: join(outputDir, "report", "html"),
        PW_TEST_HTML_REPORT_OPEN: "never",
        PLAYWRIGHT_HTML_OPEN: "never",
      },
    },
  );
  return { playwright: version, skipped };
}

/**
 * The report as one file to download: the panel never opens it, since it is a page the suite wrote. It
 * unpacks into one folder: `report/html` is Playwright's, and `report/output` what the suite put there.
 */
async function pack() {
  await rm(join(outputDir, "artefacts"), { recursive: true, force: true });
  const kept = [];
  for (const folder of ["report/html", "report/output"]) {
    const entries = await readdir(join(outputDir, folder)).catch(() => []);
    if (entries.length > 0) {
      kept.push(folder);
    }
  }
  if (kept.length > 0) {
    await run(
      "tar",
      [
        "--create",
        "--gzip",
        `--file=${join(outputDir, "report.tar.gz")}`,
        `--directory=${outputDir}`,
        ...kept,
      ],
      { quiet: true },
    );
  }
  await rm(join(outputDir, "report"), { recursive: true, force: true });
}

let summary;
try {
  summary = { ...(await main()), problem: null };
} catch (error) {
  const code = error instanceof Refusal ? error.code : "runner-failed";
  const said = error instanceof Refusal ? error.detail : String(error?.message ?? error);
  // Files are named as whoever sent them knows them.
  const detail = said?.replaceAll(`${SENT}/`, "") ?? null;
  summary = { playwright: null, skipped: [], problem: { code, detail } };
  console.log(`The suite did not run.${detail === null ? "" : `\n${detail}`}`);
}
await pack();
await writeFile(join(outputDir, "suite.json"), JSON.stringify(summary));
