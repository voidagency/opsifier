import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { playwrightVersion } from "@opsifier/contract";
import type { ActionContext } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import type { ImageInfo } from "../../../core/docker";
import { rememberBuildCache, removalOrder, snapshotBuildCache } from "../../server/build-cache";
import { formatSize, readPanelDisk } from "../../server/disk";
import { dockerCliEnv } from "../source/build/environment";
import { lastWords, runDocker } from "./docker";

/**
 * The system a test runs on: the one the panel's own image starts from, so that a server holds its
 * layers once. Playwright supports Debian and Ubuntu, and no other Linux. The Dockerfile says the same.
 */
export const TEST_IMAGE_BASE = "node:22.24.0-bookworm-slim";
const TEST_IMAGE = "opsifier/playwright";
/** Marks the image as the panel's, for the cleanup of the server to know. */
const VERSION_LABEL = "opsifier.tests";
/** Projects rarely agree on a version, and each takes about a gigabyte. */
const KEPT_VERSIONS = 3;

const MIB = 1024 ** 2;
/** A recent Docker takes 1.6 GiB of it for a moment, and the server's own services need the rest. */
const ROOM_BYTES = 2048 * MIB;
const BUILD_TIMEOUT_MS = 20 * 60_000;

/** What Chromium needs of the system when it runs without a screen, under Debian 12's names. */
const LIBRARIES = [
  "libasound2",
  "libatk-bridge2.0-0",
  "libatk1.0-0",
  "libatspi2.0-0",
  "libcairo2",
  "libcups2",
  "libdbus-1-3",
  "libdrm2",
  "libgbm1",
  "libglib2.0-0",
  "libnspr4",
  "libnss3",
  "libpango-1.0-0",
  "libx11-6",
  "libxcb1",
  "libxcomposite1",
  "libxdamage1",
  "libxext6",
  "libxfixes3",
  "libxkbcommon0",
  "libxrandr2",
];

/** Without these, the pictures of a page show empty boxes for what its own fonts don't cover. */
const FONTS = [
  "fontconfig",
  "fonts-dejavu-core",
  "fonts-freefont-ttf",
  "fonts-ipafont-gothic",
  "fonts-liberation",
  "fonts-noto-color-emoji",
  "fonts-tlwg-loma-otf",
  "fonts-unifont",
  "fonts-wqy-zenhei",
];

/**
 * What stands for the families a stylesheet leaves to the system, `system-ui` with them. With no word on
 * it, Debian takes the Chinese font, which has no bold. The first is as wide as Arial, Times or Courier,
 * and the second writes Arabic.
 */
const FONT_CHOICES = [
  ["sans-serif", "Liberation Sans", "DejaVu Sans"],
  ["serif", "Liberation Serif", "DejaVu Serif"],
  ["monospace", "Liberation Mono", "DejaVu Sans Mono"],
] as const;

const FONT_SETTINGS = [
  '<?xml version="1.0"?>',
  '<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">',
  "<fontconfig>",
  ...FONT_CHOICES.map(
    ([family, ...fonts]) =>
      `  <alias binding="strong"><family>${family}</family><prefer>${fonts.map((font) => `<family>${font}</family>`).join("")}</prefer></alias>`,
  ),
  "</fontconfig>",
];

/**
 * Node, Playwright and the one browser it needs without a screen. Playwright is installed at the very
 * top, where any folder of the container finds it: a suite that brings none uses this one. The system's
 * packages come first, in a layer every version shares.
 */
export function testDockerfile(version: string): string {
  return [
    `FROM ${TEST_IMAGE_BASE}`,
    // A list of packages that did not come would only be missed later, as a package nobody knows.
    "RUN apt-get update --error-on=any \\",
    `  && DEBIAN_FRONTEND=noninteractive apt-get install --yes --no-install-recommends ca-certificates ${[
      ...LIBRARIES,
      ...FONTS,
    ].join(" ")} \\`,
    "  && rm -rf /var/lib/apt/lists/*",
    "COPY <<'FONTS' /etc/fonts/local.conf",
    ...FONT_SETTINGS,
    "FONTS",
    "ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright PLAYWRIGHT_SKIP_BROWSER_GC=1",
    // npm refuses to install at the very top, so what it installed elsewhere is moved there.
    `RUN npm install --prefix /tmp/playwright --no-audit --no-fund --no-update-notifier --loglevel=error @playwright/test@${version} \\`,
    "  && mv /tmp/playwright/node_modules / \\",
    "  && rm -rf /tmp/* /root/.npm",
    // The browser without a screen comes alone since 1.49. Before that, it is the whole of Chromium.
    "RUN only=$(node /node_modules/playwright-core/cli.js install --help | grep --only-matching -- --only-shell | head -n 1) \\",
    "  && node /node_modules/playwright-core/cli.js install $only chromium \\",
    "  && chmod -R a+rX /ms-playwright",
    "",
  ].join("\n");
}

/** Named after its recipe too, so that a panel with another recipe builds its own. */
export const testImageName = (version: string): string =>
  `${TEST_IMAGE}:${version}-${createHash("sha256").update(testDockerfile(version)).digest("hex").slice(0, 8)}`;

async function requireRoom(deps: AppDeps): Promise<void> {
  const disk = await readPanelDisk(deps);
  if (disk !== null && disk.freeBytes < ROOM_BYTES) {
    throw new Error(
      `There is not enough free space to prepare the test browser: it needs ${formatSize(ROOM_BYTES)}, and ${formatSize(disk.freeBytes)} are free.`,
    );
  }
}

/** Images of other versions, or of an earlier recipe, past the few that are kept. */
async function removeOldImages(deps: AppDeps, current: string): Promise<void> {
  const images = (await deps.docker.listImages())
    .filter(({ labels, tags }) => labels[VERSION_LABEL] !== undefined && !tags.includes(current))
    .sort((one, other) => (other.createdAt ?? "").localeCompare(one.createdAt ?? ""));
  for (const { id } of images.slice(KEPT_VERSIONS - 1)) {
    await deps.docker.removeImage(id).catch(() => undefined);
  }
}

/**
 * Takes back the second copy of the image that a recent Docker keeps as the cache of its build, which no
 * other build will use. Where the cache and the image are the same files, it costs nothing and stays: the
 * next version starts from its system packages.
 */
async function dropSpareLayers(deps: AppDeps, before: ReadonlySet<string> | null): Promise<void> {
  if (before === null || !(await deps.docker.engineInfo()).containerdImages) {
    return;
  }
  const added = (await deps.docker.listBuildCache()).filter(({ id, inUse }) => !before.has(id) && !inUse);
  await deps.docker.removeBuildCache(removalOrder(added).map(({ id }) => id));
}

/**
 * The newest version this server already has the browser of, which is as good as any to open pages with.
 * Null when it has none yet.
 */
export function newestTestImage(images: readonly ImageInfo[]): { version: string; name: string } | null {
  const ready = images.flatMap(({ labels, tags }) => {
    const version = playwrightVersion.safeParse(labels[VERSION_LABEL]);
    const name = version.success ? testImageName(version.data) : null;
    return version.success && name !== null && tags.includes(name) ? [{ version: version.data, name }] : [];
  });
  return (
    ready.sort((one, other) => other.version.localeCompare(one.version, "en", { numeric: true }))[0] ?? null
  );
}

/** How the programs of the recipe say that something is an error. */
const ERROR_LINE = /^(?:E: |Error: |npm (?:error|ERR!) )/;
/** Where npm says it kept more, which went away with the step that failed. */
const NPM_LOG_LINE = /^npm (?:error|ERR!) A complete log of this run /;
const MAX_ERROR_LINES = 3;

/**
 * Why a build failed, from the end of what BuildKit said: the errors of the step that failed, which it
 * says again there, or an error of its own when that step had nothing to say.
 */
export function buildError(tail: readonly string[]): string {
  const step = tail.slice(tail.findLastIndex((line) => line.startsWith(" > [")) + 1);
  const said = step
    .slice(0, Math.max(step.indexOf("------"), 0))
    .map((line) => line.replace(/^\d+\.\d+\s/, "").trim())
    .filter((line) => line !== "" && !NPM_LOG_LINE.test(line));
  if (said.length > 0) {
    const errors = said.filter((line) => ERROR_LINE.test(line)).slice(0, MAX_ERROR_LINES);
    return (errors.length > 0 ? errors : said.slice(-MAX_ERROR_LINES)).join(" ");
  }
  const own = tail.findLast((line) => line.startsWith("ERROR: "));
  return own === undefined
    ? lastWords(tail)
    : own.replace(/^ERROR: (?:failed to build: )?(?:failed to solve: )?/, "");
}

/** The image that runs tests with this version of Playwright, built on this server the first time. */
export async function ensureTestImage(deps: AppDeps, ctx: ActionContext, version: string): Promise<string> {
  const image = testImageName(version);
  if ((await deps.docker.inspectImage(image).catch(() => null)) !== null) {
    return image;
  }
  ctx.phase("tests-image");
  if (deps.tools.kind !== "fake") {
    await requireRoom(deps);
  }
  ctx.log(
    `Preparing Chromium and Playwright ${version} on this server. It downloads up to 300 MB, once for each version of Playwright.`,
  );
  // A build's context is sent whole, and this one needs nothing but its recipe.
  const root = join(deps.config.dataDir, "tmp");
  await mkdir(root, { recursive: true });
  const folder = await mkdtemp(join(root, "tests-image-"));
  const cacheBefore = await snapshotBuildCache(deps, ctx.signal);
  try {
    const file = join(folder, "Dockerfile");
    await writeFile(file, testDockerfile(version));
    const result = await runDocker(deps, ctx, {
      args: [
        "buildx",
        "build",
        "--progress=plain",
        "--load",
        `--tag=${image}`,
        `--label=${VERSION_LABEL}=${version}`,
        `--file=${file}`,
        "--",
        folder,
      ],
      env: dockerCliEnv(deps),
      timeoutMs: BUILD_TIMEOUT_MS,
    });
    if (result.exitCode !== 0) {
      throw new Error(`The test browser could not be prepared. ${buildError(result.tail)}`.trim());
    }
    await dropSpareLayers(deps, cacheBefore).catch((error: unknown) => {
      deps.logger.warn({ err: error }, "Could not remove what the build of a test image left");
    });
  } finally {
    await rememberBuildCache(deps, cacheBefore);
    await rm(folder, { recursive: true, force: true });
  }
  await removeOldImages(deps, image).catch((error: unknown) => {
    deps.logger.warn({ err: error }, "Could not remove the old test images");
  });
  return image;
}
