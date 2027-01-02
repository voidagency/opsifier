import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The ready-made checks are tried here as they run in their container, on a small site, with a real browser. They are
 * skipped where there is none: `CHROMIUM_PATH` says where one is, when Playwright has none of its own.
 */
const hasBrowser = existsSync(process.env.CHROMIUM_PATH ?? chromium.executablePath());
/** Each page is given the time to become quiet, and a busy machine takes its own. */
const PATIENCE_MS = 180_000;

const POLICY = "default-src 'self'";
/** Nothing under this address ever answers. */
const SILENT = "/silent";

interface Page {
  body?: string;
  headers?: Record<string, string>;
  status?: number;
}

const form = (fields: string) => `<form method="post" action="/login">${fields}<button>Next</button></form>`;
const NAME = '<label>Name <input name="user"></label>';
const PASSWORD = '<label>Password <input type="password" name="password"></label>';

/** Asks for a choice, and starts a tool once it is accepted. */
const banner = (tool: string) => `<h1>A page</h1><script>
  const start = () => { const tool = document.createElement("script"); tool.src = "${tool}"; document.head.append(tool); };
  const choice = /choice=(\\w+)/.exec(document.cookie)?.[1];
  if (choice === "yes") start();
  if (choice === undefined) {
    const asked = document.createElement("div");
    asked.className = "cookies";
    asked.innerHTML = '<p>This site uses cookies.</p><button id="no">Refuse all</button><button id="yes">Accept all</button>';
    document.body.append(asked);
    for (const button of asked.querySelectorAll("button")) {
      button.onclick = () => { document.cookie = "choice=" + button.id + ";path=/"; asked.remove(); if (button.id === "yes") start(); };
    }
  }
</script>`;

const PAGES: Record<string, Page> = {
  "/": { body: "Home" },
  "/strict": { headers: { "content-security-policy": POLICY } },
  "/none": {},
  "/reported": { headers: { "content-security-policy-report-only": POLICY } },
  "/tool.js": { body: "" },
  "/tool-started": { body: banner("/matomo.js") },
  "/tool-missing": { body: banner("/gone/matomo.js") },
  "/tool-silent": { body: banner("/silent/matomo.js") },
  "/matomo.js": { headers: { "content-type": "text/javascript" }, body: "window.started = true" },
};

let root: string;
let server: Server;
let origin: string;
let count = 0;

/** Signs in on two pages, the name first. The account opens with the password alone when its name is `careless`. */
async function signIn(request: IncomingMessage, response: ServerResponse): Promise<Page> {
  let sent = "";
  for await (const part of request) {
    sent += part;
  }
  const given = new URLSearchParams(sent);
  const user = given.get("user");
  if (request.method === "GET") {
    return { body: form(NAME) };
  }
  if (given.get("password") === null) {
    return { body: form(`<input type="hidden" name="user" value="${user}">${PASSWORD}`) };
  }
  if (user === "careless") {
    response.setHeader("set-cookie", "session=open; Path=/");
    return { status: 303, headers: { location: "/account" } };
  }
  return { body: '<form><label>Code <input name="code"></label><button>Next</button></form>' };
}

async function answer(request: IncomingMessage, response: ServerResponse): Promise<Page | undefined> {
  const { pathname } = new URL(request.url ?? "/", "http://site");
  if (pathname.startsWith(SILENT)) {
    return undefined;
  }
  if (pathname === "/login") {
    return signIn(request, response);
  }
  // Where the sign-in page moved to.
  if (pathname === "/sign-in") {
    return { status: 303, headers: { location: "/login" } };
  }
  if (pathname === "/account") {
    return request.headers.cookie?.includes("session=open")
      ? { body: "Welcome back" }
      : { status: 303, headers: { location: "/login?next=/account" } };
  }
  return PAGES[pathname] ?? { status: 404, body: "Not found" };
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "opsifier-ready-")));
  server = createServer(async (request, response) => {
    const page = await answer(request, response);
    if (page === undefined) {
      return;
    }
    response.writeHead(page.status ?? 200, { "content-type": "text/html; charset=utf-8", ...page.headers });
    response.end(page.body ?? "<h1>A page</h1>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
  rmSync(root, { recursive: true, force: true });
});

/** What a check says of this site, as `code page: outcome reason`. */
async function look(check: string, asked: object): Promise<string[]> {
  count += 1;
  const output = join(root, `output-${count}`);
  mkdirSync(output);
  const input = join(root, `input-${count}.json`);
  await writeFile(
    input,
    JSON.stringify({
      origin,
      address: null,
      certificateElsewhere: false,
      ownHosts: [],
      cookies: [],
      credentials: null,
      settleMs: 0,
      awaited: [],
      budgetMs: PATIENCE_MS,
      devices: ["desktop"],
      ...asked,
    }),
  );
  const program = fileURLToPath(new URL(`./runner/${check}.mjs`, import.meta.url));
  const said = await new Promise<string>((resolve) => {
    let text = "";
    const run = spawn(process.execPath, [program, input, output], { timeout: PATIENCE_MS - 10_000 });
    run.stdout.on("data", (part) => {
      text += part;
    });
    run.stderr.on("data", (part) => {
      text += part;
    });
    run.on("close", () => resolve(text));
  });
  const { problem, points } = JSON.parse(readFileSync(join(output, "results.json"), "utf8"));
  expect(problem, said).toBeNull();
  return points.map((point: { code: string; page: string | null; outcome: string; reason: string | null }) =>
    [point.code, point.page, point.outcome, point.reason].filter((part) => part !== null).join(" "),
  );
}

describe.skipIf(!hasBrowser)("a ready-made check, in a real browser", { timeout: PATIENCE_MS }, () => {
  const policies = async (paths: string[], more: object = {}) =>
    (await look("content-policy", { paths, policy: null, enforce: false, accept: false, ...more })).filter(
      (line) => line.startsWith("has-a-policy"),
    );

  it("judges the policy of each page, whichever comes first", async () => {
    expect(await policies(["/strict", "/none", "/reported"])).toEqual([
      "has-a-policy /strict passed",
      "has-a-policy /none failed no-policy",
      "has-a-policy /reported warned only-reported",
    ]);
  });

  it("says of each page whether it was held to another policy than its own", async () => {
    expect(await policies(["/reported", "/strict"], { enforce: true })).toEqual([
      "has-a-policy /reported passed policy-enforced",
      "has-a-policy /strict passed",
    ]);
  });

  it("goes on past a page that never answers, and says that it could not be seen", async () => {
    const found = await look("content-policy", {
      paths: ["/strict", SILENT],
      policy: null,
      enforce: false,
      accept: false,
    });
    expect(found.filter((line) => line.includes(SILENT))).toEqual([
      `nothing-refused ${SILENT} undone page-failed`,
    ]);
  });

  const asked = {
    page: "/account",
    password: "a password",
    secret: null,
    shows: null,
    refusal: null,
    fields: null,
  };

  it.each(["/login", "/sign-in"])("knows a sign-in page that asks for the name alone: %s", async (path) => {
    expect(await look("sign-in", { ...asked, path, user: "careful" })).toEqual([
      "closed-to-visitors passed",
      "needs-a-code passed",
      "refuses-a-wrong-code skipped no-key",
      "opens-with-the-code skipped no-key",
    ]);
  });

  it("still sees the page that opens with the password alone, past such a sign-in page", async () => {
    expect((await look("sign-in", { ...asked, path: "/login", user: "careless" })).slice(0, 2)).toEqual([
      "closed-to-visitors passed",
      "needs-a-code failed password-enough",
    ]);
  });

  it.each([
    ["/tool-started", "passed"],
    ["/tool-missing", "undone not-loaded"],
    ["/tool-silent", "undone not-loaded"],
  ])("says that a tool starts once accepted only when it came: %s", async (path, outcome) => {
    const points = await look("first-visit", { paths: [path], accept: null, refuse: null, allow: [] });
    expect(points).toContain("asked passed");
    expect(points.at(-1)).toBe(`measures-accepted ${outcome}`);
  });
});
