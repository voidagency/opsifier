import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import {
  type ReadyOutcome,
  type ReadyPointCode,
  type ReadyReason,
  type StartReadyRunRequest,
  type TestDevice,
  testDevices,
} from "@opsifier/contract";
import type { Site } from "./site";

/** Results for a panel without Docker: what the real scripts write, made up, with drawings for pictures. */

type Color = readonly [number, number, number];
const PAPER: Color = [250, 250, 249];
const INK: Color = [41, 37, 36];
const LINE: Color = [214, 211, 209];
const ACCENT: Color = [13, 148, 136];
const ALARM: Color = [220, 38, 38];

class Drawing {
  private readonly pixels: Buffer;

  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.pixels = Buffer.alloc(width * height * 3);
    this.fill(0, 0, width, height, PAPER);
  }

  /** In hundredths of the width, so that a page keeps its layout on both screens. */
  block(x: number, y: number, width: number, height: number, color: Color): this {
    const unit = this.width / 100;
    this.fill(Math.round(x * unit), y, Math.round(width * unit), height, color);
    return this;
  }

  private fill(left: number, top: number, width: number, height: number, color: Color): void {
    for (let y = top; y < Math.min(top + height, this.height); y += 1) {
      for (let x = left; x < Math.min(left + width, this.width); x += 1) {
        this.pixels.set(color, (y * this.width + x) * 3);
      }
    }
  }

  png(): Buffer {
    const rows = Buffer.alloc(this.height * (this.width * 3 + 1));
    for (let y = 0; y < this.height; y += 1) {
      this.pixels.copy(rows, y * (this.width * 3 + 1) + 1, y * this.width * 3, (y + 1) * this.width * 3);
    }
    const header = Buffer.alloc(13);
    header.writeUInt32BE(this.width, 0);
    header.writeUInt32BE(this.height, 4);
    // Eight bits a channel, in red, green and blue.
    header.set([8, 2, 0, 0, 0], 8);
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(rows)),
      chunk("IEND", Buffer.alloc(0)),
    ]);
  }
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const check = Buffer.alloc(4);
  check.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, check]);
}

function drawPage(width: number, height: number, accent: Color): Buffer {
  const page = new Drawing(width, height)
    .block(0, 0, 100, 36, INK)
    .block(4, 12, 14, 12, PAPER)
    .block(4, 60, 92, Math.round(height / 4), accent)
    .block(8, 80, 40, 14, PAPER)
    .block(8, 104, 28, 8, PAPER);
  for (let y = 80 + Math.round(height / 4); y < height - 20; y += 22) {
    page.block(4, y, y % 3 === 0 ? 62 : 88, 8, LINE);
  }
  return page.png();
}

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

const write = (folder: string, name: string, value: unknown): Promise<void> =>
  writeFile(join(folder, name), JSON.stringify(value));

/** The name a page would have: the last part of its path, or the site's own. */
const titleOf = (path: string, site: Site): string =>
  path.split("/").filter(Boolean).at(-1)?.replaceAll("-", " ") ?? new URL(site.origin).hostname;

/**
 * Nothing is written over what a test put there. A path that says it is missing is, and an image whose tag
 * says it is broken answers with an error everywhere.
 */
export async function simulatePages(
  folder: string,
  site: Site,
  paths: readonly string[],
  image: string | null,
): Promise<void> {
  if (await exists(join(folder, "results.json"))) {
    return;
  }
  const broken = /:[^/]*broken/.test(image ?? "");
  const pages: unknown[] = [];
  for (const path of paths) {
    for (const device of ["desktop", "phone"] as const) {
      const status = broken ? 500 : path.includes("missing") ? 404 : 200;
      const failed = status !== 200;
      const screenshot = `page-${pages.length + 1}.png`;
      const [width, height] = device === "desktop" ? [640, 420] : [220, 420];
      await writeFile(join(folder, screenshot), drawPage(width, height, failed ? ALARM : ACCENT));
      pages.push({
        path,
        device,
        url: `${site.origin}${path}`,
        title: broken ? "Server error" : failed ? "Not found" : titleOf(path, site),
        httpStatus: status,
        words: failed ? 6 : 180 + path.length * 4,
        durationMs: 640 + pages.length * 35,
        problems: [
          ...(failed
            ? [{ level: "error", code: "http-status", detail: null, url: null, status, count: 1 }]
            : []),
          ...(path === paths[0] && device === "phone"
            ? [{ level: "warning", code: "wide-page", detail: "24", url: null, status: null, count: 1 }]
            : []),
        ],
        screenshot,
      });
    }
  }
  const links = ["/about", "/contact", "/blog"].filter((path) => !paths.includes(path));
  await write(folder, "results.json", { version: 1, notes: [], links, pages });
}

interface MadeUp {
  code: ReadyPointCode;
  outcome?: ReadyOutcome;
  reason?: ReadyReason;
  seen?: string[];
  page?: string;
}

const TOOL = "Google Analytics: www.google-analytics.com/g/collect";

/** What a ready-made check would say of a site that gets it right, or of one whose image is said to be broken. */
function madeUp(request: StartReadyRunRequest, paths: readonly string[], broken: boolean): MadeUp[] {
  switch (request.kind) {
    case "first-visit":
      return [
        { code: "nothing-kept-before" },
        broken
          ? { code: "nothing-sent-before", outcome: "failed", seen: [TOOL] }
          : { code: "nothing-sent-before" },
        { code: "no-tool-before" },
        { code: "no-other-site-before", outcome: "warned", seen: ["fonts.example.com"] },
        { code: "asked", seen: ["Accept all", "Refuse all"] },
        { code: "can-refuse", seen: ["Accept all", "Refuse all"] },
        { code: "nothing-kept-refused" },
        { code: "nothing-sent-refused" },
        { code: "refusal-remembered" },
        { code: "measures-accepted", seen: [TOOL] },
      ];
    case "sign-in": {
      const after: MadeUp[] =
        request.secret === undefined
          ? [
              { code: "refuses-a-wrong-code", outcome: "skipped", reason: "no-key" },
              { code: "opens-with-the-code", outcome: "skipped", reason: "no-key" },
            ]
          : [
              { code: "refuses-a-wrong-code", seen: [`${request.page}: 403`] },
              { code: "opens-with-the-code", seen: [`${request.page}: 200`] },
            ];
      const stopped: MadeUp[] = [
        {
          code: "needs-a-code",
          outcome: "failed",
          reason: "password-enough",
          seen: [`${request.page}: 200`],
        },
        { code: "refuses-a-wrong-code", outcome: "undone", reason: "password-enough" },
        { code: "opens-with-the-code", outcome: "undone", reason: "password-enough" },
      ];
      return [
        { code: "closed-to-visitors", seen: [`${request.page}: 403`] },
        ...(broken
          ? stopped
          : [{ code: "needs-a-code", seen: [`${request.page}: 403`] } as MadeUp, ...after]),
      ];
    }
    case "content-policy":
      return paths.flatMap((page): MadeUp[] => [
        {
          code: "has-a-policy",
          page,
          ...(request.policy === undefined ? {} : { reason: "policy-tried" as const }),
          seen: [request.policy ?? "default-src 'self'"],
        },
        broken
          ? { code: "nothing-refused", page, outcome: "failed", seen: ["script-src-elem inline (/:12)"] }
          : { code: "nothing-refused", page },
        { code: "refuses-a-slipped-script", page },
      ]);
  }
}

export async function simulateReady(
  folder: string,
  request: StartReadyRunRequest,
  paths: readonly string[],
  image: string | null,
): Promise<void> {
  if (await exists(join(folder, "results.json"))) {
    return;
  }
  const broken = /:[^/]*broken/.test(image ?? "");
  const points: unknown[] = [];
  const devices: readonly TestDevice[] = request.kind === "sign-in" ? ["desktop"] : testDevices;
  for (const device of devices) {
    const picture = `test-${devices.indexOf(device) + 1}.png`;
    const [width, height] = device === "desktop" ? [640, 420] : [220, 420];
    await writeFile(join(folder, picture), drawPage(width, height, broken ? ALARM : ACCENT));
    madeUp(request, paths, broken).forEach((point, index) => {
      points.push({
        device,
        page: null,
        outcome: "passed",
        reason: null,
        seen: [],
        more: 0,
        pictures: index === 0 ? [picture] : [],
        ...point,
      });
    });
  }
  await write(folder, "results.json", { version: 1, problem: null, notes: [], points });
}

const FAILURE = [
  "Error: expect(locator).toBeVisible() failed",
  "",
  "Locator: getByRole('alert')",
  "Expected: visible",
  "Timeout: 5000ms",
  "",
  "  18 |   await page.getByRole('button', { name: 'Pay' }).click();",
  "> 19 |   await expect(page.getByRole('alert')).toBeVisible();",
  "     |                                         ^",
  "  20 | });",
].join("\n");

export async function simulateSuite(folder: string): Promise<void> {
  if (!(await exists(join(folder, "suite.json")))) {
    await write(folder, "suite.json", { playwright: null, skipped: [], problem: null });
  }
  if (await exists(join(folder, "results.json"))) {
    return;
  }
  const test = (title: string, project: string, line: number, more: object = {}) => ({
    title,
    project,
    file: "checkout.spec.ts",
    line,
    status: "passed",
    durationMs: 900 + line * 40,
    retries: 0,
    errors: [],
    pictures: [],
    ...more,
  });
  await writeFile(join(folder, "test-1.png"), drawPage(640, 420, ALARM));
  await write(folder, "results.json", {
    version: 1,
    status: "failed",
    total: 6,
    counts: { passed: 4, failed: 1, flaky: 1, skipped: 0 },
    tests: [
      test("Checkout › refuses an empty card number", "desktop", 16, {
        status: "failed",
        errors: [FAILURE],
        pictures: [{ file: "test-1.png", name: "screenshot" }],
      }),
      test("Checkout › refuses an empty card number", "phone", 16),
      test("Checkout › keeps the cart after a reload", "desktop", 24),
      test("Checkout › keeps the cart after a reload", "phone", 24, { status: "flaky", retries: 1 }),
      test("Home › shows the products", "desktop", 5),
      test("Home › shows the products", "phone", 5),
    ],
    errors: [],
  });
}
