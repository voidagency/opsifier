import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http, { type IncomingHttpHeaders } from "node:http";
import net from "node:net";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PREVIEW_PROGRAM } from "./preview-program";

/** The program runs for real, in front of a development server of a few lines. */

const PANEL = "https://panel.example.com/studio-inspector.js";
const SITE = "site.example.com";
const TAG = `<script async src="${PANEL}"></script>`;
const PATIENCE = { timeout: 15_000, interval: 25 };

/** A development server, which answers by the address it is asked for, and says what it was asked with. */
const SERVER = String.raw`
import { createHash } from "node:crypto";
import http from "node:http";
import zlib from "node:zlib";
const page = "<!doctype html><html><head><title>Été</title></head><body><h1>Où ça ?</h1></body></html>";
const html = { "content-type": "text/html; charset=utf-8" };
const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, "http://x");
  if (url.pathname === "/asked") {
    const parts = [];
    for await (const part of request) parts.push(part);
    const body = Buffer.concat(parts);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ method: request.method, url: request.url, headers: request.headers, size: body.length, sum: createHash("sha256").update(body).digest("hex") }));
  } else if (url.pathname.includes("/_next/") || url.pathname === "/form") {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ headers: request.headers }));
  } else if (url.pathname === "/packed") {
    response.writeHead(200, { ...html, "content-encoding": "gzip" });
    response.end(zlib.gzipSync(page));
  } else if (url.pathname === "/rules") {
    response.writeHead(200, { ...html, "x-frame-options": "SAMEORIGIN", "content-security-policy": url.searchParams.get("policy") });
    response.end(page);
  } else if (url.pathname === "/piece") {
    response.writeHead(200, html);
    response.end("<li>One more</li>");
  } else if (url.pathname === "/slow") {
    response.writeHead(200, html);
    response.write("<html><head><title>A</title></he");
    setTimeout(() => response.write("ad><body>First"), 100);
    setTimeout(() => response.end("Last</body></html>"), 1500);
  } else if (url.pathname === "/away") {
    response.writeHead(302, { location: url.searchParams.get("to") });
    response.end();
  } else if (url.pathname === "/again") {
    response.end("Bye");
    server.close();
    server.closeAllConnections();
    setTimeout(() => listen(), 700);
  } else if (url.pathname === "/end") {
    response.end("Bye");
    setTimeout(() => process.exit(7), 50);
  } else {
    response.writeHead(200, { ...html, "x-directory": process.cwd(), "x-node-env": String(process.env.NODE_ENV), "x-husky": String(process.env.HUSKY), "x-hostname": String(process.env.HOSTNAME) });
    response.end(page);
  }
});
server.on("upgrade", (request, socket) => {
  socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nx-origin: " + request.headers.origin + "\r\nx-host: " + request.headers.host + "\r\n\r\n");
  socket.on("data", (data) => socket.write("heard " + data));
  socket.on("error", () => undefined);
});
const listen = () => server.listen(Number(process.env.PORT), process.env.ADDRESS || "127.0.0.1");
setTimeout(listen, Number(process.env.LATE || 0));
`;

let root: string;
let program: ChildProcess | null;
let ended: Promise<number | null>;
let said: string;
let listen: number;

/** Below those that a system hands out by itself: another test could be given it before it is used here. */
const freePort = () =>
  new Promise<number>((resolve) => {
    const port = 20_000 + Math.floor(Math.random() * 10_000);
    const server = net.createServer();
    server.on("error", () => resolve(freePort()));
    server.listen(port, () => server.close(() => resolve(port)));
  });

function write(path: string, text: string, mode?: number): void {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  if (mode !== undefined) {
    chmodSync(file, mode);
  }
}

/** Package managers that only say they were called, with what, where, and leave a `node_modules`. */
function playTools(ends = 0, says = ":"): void {
  for (const tool of ["bun", "yarn", "npm", "pnpm"]) {
    write(
      `bin/${tool}`,
      `#!/bin/sh\necho "${tool} $* in $PWD, $NODE_ENV" >> ${join(root, "calls")}\nmkdir -p node_modules\n${says}\n[ -e ${join(root, "hold")} ] && while [ -e ${join(root, "hold")} ]; do sleep 0.05; done\nexit ${ends}\n`,
      0o755,
    );
  }
}
const calls = () =>
  existsSync(join(root, "calls"))
    ? readFileSync(join(root, "calls"), "utf8")
        .trim()
        .split("\n")
        .map((line) => line.replaceAll(join(root, "app"), "/app"))
    : [];

async function start(env: Record<string, string> = {}): Promise<void> {
  listen = await freePort();
  said = "";
  const child = spawn(process.execPath, [join(root, "preview.mjs")], {
    env: {
      PATH: `${join(root, "bin")}:${dirname(process.execPath)}:${process.env.PATH}`,
      HOME: root,
      OPSIFIER_STUDIO_ROOT: join(root, "app"),
      OPSIFIER_STUDIO_LISTEN: String(listen),
      OPSIFIER_STUDIO_PORT: String(await freePort()),
      OPSIFIER_STUDIO_COMMAND: `exec "${process.execPath}" ${join(root, "server.mjs")}`,
      OPSIFIER_STUDIO_INSPECTOR_URL: PANEL,
      OPSIFIER_STUDIO_TRY_AGAIN_MS: "300",
      OPSIFIER_STUDIO_SETTLE_MS: "1500",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on("data", (chunk) => {
      said += chunk;
    });
  }
  program = child;
  ended = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
}

interface Got {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  /** When each part came, from the start. */
  parts: { after: number; text: string }[];
}

const BROWSER = { host: SITE, accept: "text/html,*/*", "sec-fetch-dest": "iframe" };
const SCRIPT = { host: SITE, accept: "*/*", "sec-fetch-dest": "empty" };

function ask(
  path: string,
  headers: Record<string, string> = BROWSER,
  { method = "GET", body }: { method?: string; body?: Buffer } = {},
): Promise<Got> {
  return new Promise((resolve, reject) => {
    const begun = Date.now();
    const request = http.request(
      { port: listen, host: "127.0.0.1", path, method, headers, agent: false },
      (response) => {
        const parts: Got["parts"] = [];
        const bytes: Buffer[] = [];
        response.on("data", (chunk: Buffer) => {
          bytes.push(chunk);
          parts.push({ after: Date.now() - begun, text: chunk.toString() });
        });
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(bytes).toString(),
            parts,
          }),
        );
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

/** Waits for the development server itself to answer. */
async function open(env: Record<string, string> = {}): Promise<void> {
  await start(env);
  await vi.waitFor(async () => {
    expect((await ask("/")).status).toBe(200);
  }, PATIENCE);
}

const asked = async (path: string, headers: Record<string, string>, more = {}) =>
  JSON.parse((await ask(path, headers, more)).body) as {
    headers: Record<string, string>;
    size: number;
    sum: string;
  };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "opsifier-preview-"));
  program = null;
  write("preview.mjs", PREVIEW_PROGRAM);
  write("server.mjs", SERVER);
  mkdirSync(join(root, "app"));
});

afterEach(async () => {
  if (program !== null && program.exitCode === null) {
    program.kill("SIGTERM");
    await ended;
  }
  rmSync(root, { recursive: true, force: true });
});

describe("the packages of a previewed project", () => {
  it.each([
    ["bun.lock", "", "bun install --no-save"],
    ["yarn.lock", "# yarn lockfile v1\n", "yarn install --pure-lockfile --non-interactive"],
    ["yarn.lock", "__metadata:\n  version: 8\n", "yarn install --immutable"],
    ["pnpm-lock.yaml", "", "pnpm install --frozen-lockfile"],
    ["package-lock.json", "{}", "npm ci --no-audit --no-fund"],
  ])("are installed by the tool that wrote %s, from the folder that has it", async (lock, text, line) => {
    playTools();
    write("app/package.json", '{"workspaces":["apps/*"]}');
    write(`app/${lock}`, text);
    write("app/apps/site/package.json", "{}");

    await open({ OPSIFIER_STUDIO_DIRECTORY: "apps/site" });

    expect(calls()).toEqual([`${line} in /app, development`]);
    const { headers } = await ask("/");
    expect(headers["x-directory"]).toMatch(/\/app\/apps\/site$/);
    expect(headers).toMatchObject({ "x-node-env": "development", "x-husky": "0" });
  });

  it("are left alone until what asks for them changes, and follow the project's own command", async () => {
    playTools();
    write("app/package.json", '{"packageManager":"npm@11.0.0"}');
    write("app/yarn.lock", "# yarn lockfile v1\n");
    write("app/package-lock.json", "{}");
    const again = async (env = {}) => {
      if (program !== null) {
        program.kill("SIGTERM");
        expect(await ended).toBe(0);
      }
      await open(env);
    };

    await again();
    await again();
    expect(calls()).toEqual(["npm ci --no-audit --no-fund in /app, development"]);

    write("app/package-lock.json", '{"packages":{}}');
    await again();
    expect(calls()).toHaveLength(2);

    await again({ OPSIFIER_STUDIO_INSTALL: "yarn install --flat" });
    expect(calls().at(-1)).toBe("yarn install --flat in /app, development");
  });

  it("leave the window open when they cannot be installed, which says why", async () => {
    playTools(9, 'echo "error <site> wants Node 24, with $API_TOKEN"');
    write("app/package.json", "{}");
    write("app/yarn.lock", "# yarn lockfile v1\n");
    await start({ API_TOKEN: "s3cret-value", OPSIFIER_STUDIO_TRY_AGAIN_MS: "60000" });
    await vi.waitFor(async () => {
      expect((await ask("/")).body).toContain("The preview did not start");
    }, PATIENCE);

    const page = await ask("/", { ...BROWSER, "accept-language": "fr" });
    expect(page.status).toBe(504);
    expect(page.body).toContain("Les paquets du projet n'ont pas pu être installés (code de sortie 9).");
    // The end of what was printed, as text, without the value of a variable that is a secret by its name.
    expect(page.body).toContain("<pre>error &lt;site> wants Node 24, with ***</pre>");
    const line = await ask("/", { host: SITE, accept: "*/*" });
    expect(line.body).toBe(
      "The preview did not start. The project's packages could not be installed (exit code 9). It is tried again by itself while this page is open.\n\nerror <site> wants Node 24, with ***\n",
    );
    expect(said).toContain("The packages could not be installed (exit code 9): yarn install");
    expect(calls()).toHaveLength(1);

    // Whoever puts them right does not have to say so.
    playTools();
    write("app/package.json", '{"engines":{}}');
    await vi.waitFor(async () => expect((await ask("/")).status).toBe(200), PATIENCE);
    expect(calls()).toHaveLength(2);
  });

  it("hide the password of every address in what they print, whatever its variable is called", async () => {
    playTools(
      9,
      'echo "no answer from $QUEUE"; echo "user shop, password a/b@c-d%21"; echo "nor from https://ci-user@pkg.example.com/@team/ui, see https://docs.example.com/@team"',
    );
    write("app/package.json", "{}");
    await start({
      QUEUE: "amqp://shop:a/b@c-d%21@queue.example.com:5672/shop",
      OPSIFIER_STUDIO_TRY_AGAIN_MS: "60000",
    });
    await vi.waitFor(async () => {
      expect((await ask("/", { host: SITE, accept: "*/*" })).body).toContain(
        "\n\nno answer from amqp://***@queue.example.com:5672/shop\nuser shop, password ***\nnor from https://***@pkg.example.com/@team/ui, see https://docs.example.com/@team\n",
      );
    }, PATIENCE);
  });

  it("are tried again for someone who looks, and for nobody else", async () => {
    playTools(9);
    write("app/package.json", "{}");
    await start();
    await vi.waitFor(() => expect(said).toContain("could not be installed"), PATIENCE);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(calls()).toHaveLength(1);

    await ask("/");
    await vi.waitFor(() => expect(calls()).toHaveLength(2), PATIENCE);
  });

  it("are waited for with a page that says so, in the language of who looks", async () => {
    playTools();
    write("hold", "");
    write("app/package.json", "{}");
    await start();
    await vi.waitFor(() => expect(calls()).toHaveLength(1), PATIENCE);

    const page = await ask("/", { ...BROWSER, "accept-language": "fr-FR,fr;q=0.9,en;q=0.8" });
    expect(page.status).toBe(504);
    expect(page.headers).toMatchObject({ "retry-after": "3", "cache-control": "no-store" });
    expect(page.body).toContain('<meta http-equiv="refresh" content="3">');
    expect(page.body).toContain("Installation des paquets du projet.");
    // An agent asks with curl, a page's script with fetch: a line says it.
    const line = await ask("/", { host: SITE, accept: "*/*" });
    expect([line.status, line.body]).toEqual([
      504,
      "The preview is getting ready. Installing the project's packages. The first time takes a few minutes.\n",
    ]);

    rmSync(join(root, "hold"));
    await vi.waitFor(async () => expect((await ask("/")).status).toBe(200), PATIENCE);
  });
});

describe("the development server behind the window", () => {
  it("is started in its folder once the project has it", async () => {
    await start({ OPSIFIER_STUDIO_DIRECTORY: "apps/site", OPSIFIER_STUDIO_TRY_AGAIN_MS: "60000" });
    await vi.waitFor(async () => {
      expect((await ask("/")).body).toContain("The project has no folder apps/site at the moment.");
    }, PATIENCE);
    expect(said).toContain("The project has no folder apps/site.");

    playTools();
    write("app/apps/site/package.json", "{}");
    await vi.waitFor(async () => expect((await ask("/")).status).toBe(200), PATIENCE);
  });

  it("is found at either of the addresses a computer has for itself", async () => {
    await open({ ADDRESS: "::1" });
    expect((await ask("/")).body).toContain("Où ça ?");
  });

  it("is not told to answer at the container's own name only, which is what Docker calls it", async () => {
    await open({ HOSTNAME: hostname() });
    expect((await ask("/")).headers["x-hostname"]).toBe("0.0.0.0");
    program?.kill("SIGTERM");
    await ended;
    await open({ HOSTNAME: "site.internal" });
    expect((await ask("/")).headers["x-hostname"]).toBe("site.internal");
  });

  it("may start again: the window waits for it", async () => {
    await open();
    expect((await ask("/again")).body).toBe("Bye");
    await vi.waitFor(async () => expect((await ask("/")).status).toBe(504), PATIENCE);
    await vi.waitFor(async () => expect((await ask("/")).status).toBe(200), PATIENCE);
  });

  it("is started again when it ends by itself, once the window has said so", async () => {
    await open({ OPSIFIER_STUDIO_TRY_AGAIN_MS: "1000" });
    await ask("/end");
    await vi.waitFor(async () => {
      expect((await ask("/")).body).toContain("The development server stopped (exit code 7).");
    }, PATIENCE);
    expect(said).toContain("The development server ended by itself (exit code 7).");
    await vi.waitFor(async () => expect((await ask("/")).status).toBe(200), PATIENCE);
    // Nothing of the first one stays, which would hold the port of the next.
    expect(said.match(/Starting:/g)).toHaveLength(2);
  });

  it("is said to lack memory when it was killed for it", async () => {
    await start({
      OPSIFIER_STUDIO_COMMAND: "echo rendering; kill -KILL $$",
      OPSIFIER_STUDIO_TRY_AGAIN_MS: "60000",
    });
    await vi.waitFor(async () => {
      const { body } = await ask("/", { host: SITE, accept: "*/*" });
      expect(body).toContain(
        "The development server stopped (exit code 137). It may have used all the memory",
      );
      expect(body).toContain("\n\nrendering\n");
    }, PATIENCE);
  });

  /** The same page at each of these ports: the window's, or the development server's own. */
  const pagesAt = async (ports: readonly number[]) => {
    const pages = [];
    for (listen of ports) {
      const { status, body } = await ask("/");
      pages.push(`${status}${body.includes(TAG) ? " with the inspector" : ""}`);
    }
    return pages;
  };

  it("has the port it keeps to when the rest of its project asks for it there, and the window has the others", async () => {
    const ports = [await freePort(), await freePort(), await freePort()] as const;
    await start({
      OPSIFIER_STUDIO_LISTEN: ports.join(","),
      OPSIFIER_STUDIO_COMMAND: `PORT=${ports[1]} ADDRESS=:: exec "${process.execPath}" ${join(root, "server.mjs")}`,
    });
    const seen = ["200 with the inspector", "200", "200 with the inspector"];
    await vi.waitFor(async () => expect(await pagesAt(ports)).toEqual(seen), PATIENCE);
    expect(said).toContain("EADDRINUSE");
    [listen] = ports;
    const { headers } = await asked("/_next/a.js", { ...SCRIPT, origin: `https://${SITE}` });
    expect(headers.origin).toBe(`http://localhost:${ports[1]}`);

    // It starts again at once at that port, when it ends by itself.
    await ask("/end");
    await vi.waitFor(() => expect(said).toContain("ended by itself (exit code 7)"), PATIENCE);
    await vi.waitFor(async () => expect(await pagesAt(ports)).toEqual(seen), PATIENCE);
    expect(said.split("[studio] Starting: ")).toHaveLength(4);
  }, 40_000);

  it("can keep to several of them, one of which takes longer to come", async () => {
    const ports = [await freePort(), await freePort(), await freePort()] as const;
    const servers = ports
      .slice(1)
      .map(
        (port, at) => `(sleep ${at}; PORT=${port} exec "${process.execPath}" ${join(root, "server.mjs")}) &`,
      );
    await start({
      ADDRESS: "::",
      OPSIFIER_STUDIO_SETTLE_MS: "6000",
      OPSIFIER_STUDIO_LISTEN: ports.join(","),
      OPSIFIER_STUDIO_COMMAND: `${servers.join(" ")} wait`,
    });
    const seen = ["200 with the inspector", "200", "200"];
    await vi.waitFor(async () => expect(await pagesAt(ports)).toEqual(seen), PATIENCE);
  }, 40_000);

  it("has its port again when it ends while the others still have time to come", async () => {
    const ports = [await freePort(), await freePort(), await freePort()] as const;
    await start({
      OPSIFIER_STUDIO_LISTEN: ports.join(","),
      OPSIFIER_STUDIO_SETTLE_MS: "4000",
      OPSIFIER_STUDIO_COMMAND: `PORT=${ports[1]} ADDRESS=:: exec "${process.execPath}" ${join(root, "server.mjs")}`,
    });
    [listen] = ports;
    await vi.waitFor(async () => expect((await ask("/")).status).toBe(200), PATIENCE);
    await ask("/end");
    await vi.waitFor(() => expect(said).toContain("ended by itself (exit code 7)"), PATIENCE);
    const seen = ["200 with the inspector", "200", "200 with the inspector"];
    await vi.waitFor(async () => expect(await pagesAt(ports)).toEqual(seen), PATIENCE);
    expect(said.split("[studio] Starting: ")).toHaveLength(4);
  }, 40_000);

  it("leaves the window all of its ports when it is another thing that kept it from starting", async () => {
    const ports = [await freePort(), await freePort()] as const;
    const ready = join(root, "ready");
    await start({
      OPSIFIER_STUDIO_LISTEN: ports.join(","),
      OPSIFIER_STUDIO_COMMAND: `[ -e ${ready} ] || exit 3; exec "${process.execPath}" ${join(root, "server.mjs")}`,
    });
    await vi.waitFor(async () => {
      for (listen of ports) {
        expect((await ask("/")).body).toContain("The development server stopped (exit code 3).");
      }
    }, PATIENCE);

    writeFileSync(ready, "");
    const seen = ["200 with the inspector", "200 with the inspector"];
    await vi.waitFor(async () => expect(await pagesAt(ports)).toEqual(seen), PATIENCE);

    // It took none of them: the window keeps them while it starts again, and says so there.
    await ask("/end");
    await vi.waitFor(() => expect(said).toContain("ended by itself (exit code 7)"), PATIENCE);
    while ((await ask("/")).status !== 200) {
      expect(said.split("[studio] Starting: ").length).toBeLessThan(6);
    }
    expect(listen).toBe(ports[1]);
  }, 40_000);

  it("leaves nothing of it behind when it ends", async () => {
    const port = await freePort();
    await start({
      OPSIFIER_STUDIO_COMMAND: `PORT=${port} "${process.execPath}" ${join(root, "server.mjs")} & sleep 1; exit 3`,
      OPSIFIER_STUDIO_TRY_AGAIN_MS: "60000",
    });
    await vi.waitFor(() => expect(said).toContain("ended by itself (exit code 3)"), PATIENCE);
    await vi.waitFor(
      () =>
        expect(
          new Promise((resolve, reject) => {
            const socket = net.connect(port, "127.0.0.1");
            socket.on("connect", () => {
              socket.destroy();
              resolve("it still answers");
            });
            socket.on("error", reject);
          }),
        ).rejects.toThrow(/ECONNREFUSED/),
      PATIENCE,
    );
  });

  it("is stopped with all it started", async () => {
    const port = await freePort();
    await open({
      OPSIFIER_STUDIO_COMMAND: `"${process.execPath}" ${join(root, "server.mjs")} & PORT=${port} "${process.execPath}" ${join(root, "server.mjs")} & wait`,
    });
    const child = () =>
      new Promise<boolean>((resolve) => {
        const socket = net.connect(port, "127.0.0.1");
        socket.on("connect", () => {
          socket.destroy();
          resolve(true);
        });
        socket.on("error", () => resolve(false));
      });
    await vi.waitFor(async () => expect(await child()).toBe(true), PATIENCE);

    program?.kill("SIGTERM");
    expect(await ended).toBe(0);
    await vi.waitFor(async () => expect(await child()).toBe(false), PATIENCE);
  });
});

describe("a page seen through the window", () => {
  const page = (tag: string) =>
    `<!doctype html><html><head><title>Été</title>${tag}</head><body><h1>Où ça ?</h1></body></html>`;

  it("has the panel's inspector, whatever its letters and however it came", async () => {
    await open();
    for (const path of ["/", "/packed"]) {
      const got = await ask(path);
      expect(got.body, path).toBe(page(TAG));
      expect(got.headers["content-encoding"]).toBeUndefined();
      expect(got.headers["content-length"]).toBeUndefined();
    }
    // Opened in a tab, or by a browser that says less.
    expect((await ask("/", { ...BROWSER, "sec-fetch-dest": "document" })).body).toBe(page(TAG));
    expect((await ask("/", { host: SITE, accept: "text/html" })).body).toBe(page(TAG));
  });

  it("is sent as it comes, not once it has ended", async () => {
    await open();
    const { body, parts } = await ask("/slow");
    expect(body).toBe(`<html><head><title>A</title>${TAG}</head><body>FirstLast</body></html>`);
    expect(parts.find(({ text }) => text.includes("First"))?.after).toBeLessThan(1000);
  });

  it("is left as it is when a script asks for it, or when it is only a piece of one", async () => {
    await open();
    expect((await ask("/", SCRIPT)).body).toBe(page(""));
    expect((await ask("/piece")).body).toBe("<li>One more</li>");
    const packed = await ask("/packed", SCRIPT);
    expect(packed.headers["content-encoding"]).toBe("gzip");
  });

  it("may be framed by the panel and load its inspector, and keeps its other rules", async () => {
    await open();
    const rules = async (policy: string) => {
      const got = await ask(`/rules?policy=${encodeURIComponent(policy)}`);
      expect(got.headers["x-frame-options"]).toBeUndefined();
      return { policy: got.headers["content-security-policy"], body: got.body };
    };
    const panel = "https://panel.example.com";

    expect(await rules("frame-ancestors 'self'")).toMatchObject({ policy: undefined, body: page(TAG) });
    expect(await rules("default-src 'self'; frame-ancestors 'none'; img-src *")).toMatchObject({
      policy: `default-src 'self'; img-src *; script-src 'self' ${panel}`,
    });
    expect(await rules("script-src 'none'; object-src 'none'")).toMatchObject({
      policy: `script-src ${panel}; object-src 'none'`,
    });
    expect(await rules("script-src 'nonce-q8XQ==' 'strict-dynamic', img-src 'self'")).toEqual({
      policy: `script-src 'nonce-q8XQ==' 'strict-dynamic' ${panel}, img-src 'self'`,
      body: page(`<script async src="${PANEL}" nonce="q8XQ=="></script>`),
    });
  });

  it("goes without the inspector on a server whose panel has no address yet", async () => {
    await open({ OPSIFIER_STUDIO_INSPECTOR_URL: "" });
    expect((await ask("/")).body).toBe(page(""));
  });
});

describe("what a site's own pages ask for", () => {
  const own = { ...SCRIPT, origin: `https://${SITE}` };

  it("looks to the development server as if it came from its own computer, for its own files only", async () => {
    await open({ OPSIFIER_STUDIO_PORT: "39871" });
    for (const path of ["/_next/data.json", "/fr/_next/static/a.js"]) {
      expect((await asked(path, own)).headers.origin, path).toBe("http://localhost:39871");
    }
    // A form checks that it was sent from the site: the address it sees stays the site's.
    expect((await asked("/form", own, { method: "POST" })).headers).toMatchObject({
      origin: `https://${SITE}`,
      host: SITE,
    });
    expect((await asked("/_next/a.js", { ...own, origin: "https://elsewhere.example" })).headers.origin).toBe(
      "https://elsewhere.example",
    );
    expect((await asked("/_next/a.js", SCRIPT)).headers.origin).toBeUndefined();
  });

  it("keeps its reload connection open, both ways, at each port the window answers on", async () => {
    const ports = [await freePort(), await freePort()];
    await start({ OPSIFIER_STUDIO_PORT: "39872", OPSIFIER_STUDIO_LISTEN: ports.join(",") });
    for (listen of ports) {
      await vi.waitFor(async () => {
        expect((await ask("/")).status).toBe(200);
      }, PATIENCE);
    }
    const socket = net.connect(listen, "127.0.0.1");
    let heard = "";
    socket.on("data", (chunk) => {
      heard += chunk;
    });
    socket.write(
      `GET /_next/webpack-hmr HTTP/1.1\r\nHost: ${SITE}\r\nOrigin: https://${SITE}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
    );
    await vi.waitFor(() => expect(heard).toContain("101 Switching Protocols"), PATIENCE);
    expect(heard).toContain("x-origin: http://localhost:39872");
    expect(heard).toContain(`x-host: ${SITE}`);
    socket.write("hello");
    await vi.waitFor(() => expect(heard).toContain("heard hello"), PATIENCE);
    socket.destroy();
  });

  it("goes whole, whatever its size", async () => {
    await open();
    const body = Buffer.alloc(3 * 1024 * 1024, "studio");
    const chunked = await asked(
      "/asked",
      { ...SCRIPT, "transfer-encoding": "chunked" },
      { method: "POST", body },
    );
    const sized = await asked(
      "/asked",
      { ...SCRIPT, "content-length": String(body.length), expect: "100-continue" },
      { method: "PUT", body },
    );
    expect(chunked.size).toBe(body.length);
    expect(sized.sum).toBe(chunked.sum);
  });
});

describe("a site that goes by a name of its own", () => {
  it("hears that name everywhere, and its redirections stay in the window", async () => {
    await open({ OPSIFIER_STUDIO_HOST: "www.shop.example" });
    const { headers } = await asked(
      "/form",
      {
        ...SCRIPT,
        origin: `https://${SITE}`,
        referer: `https://${SITE}/fr/cart?a=1`,
        "x-forwarded-proto": "https",
        "x-forwarded-host": SITE,
      },
      { method: "POST" },
    );
    expect(headers).toMatchObject({
      host: "www.shop.example",
      "x-forwarded-host": "www.shop.example",
      origin: "https://www.shop.example",
      referer: "https://www.shop.example/fr/cart?a=1",
    });
    const away = async (to: string) => (await ask(`/away?to=${encodeURIComponent(to)}`)).headers.location;
    expect(await away("https://www.shop.example/fr/done?x=1#top")).toBe("/fr/done?x=1#top");
    expect(await away("https://pay.example/start")).toBe("https://pay.example/start");
    expect(await away("/fr")).toBe("/fr");
  });
});

describe("the window alone", () => {
  it("stands in front of a site that another service runs, and says when it does not answer", async () => {
    const port = await freePort();
    await start({ OPSIFIER_STUDIO_TARGET: `127.0.0.1:${port}`, OPSIFIER_STUDIO_COMMAND: "exit 3" });
    await vi.waitFor(async () => {
      expect(await ask("/")).toMatchObject({ status: 504 });
    }, PATIENCE);
    expect((await ask("/")).body).toContain("The site does not answer yet.");

    const site = spawn(process.execPath, [join(root, "server.mjs")], {
      env: { PORT: String(port), NODE_ENV: "production", HUSKY: "0" },
    });
    try {
      await vi.waitFor(async () => expect((await ask("/")).body).toContain(TAG), PATIENCE);
      // The site's own rules on where a request comes from are not lifted.
      expect((await asked("/_next/a.js", { ...SCRIPT, origin: `https://${SITE}` })).headers.origin).toBe(
        `https://${SITE}`,
      );
    } finally {
      site.kill();
    }
    await vi.waitFor(async () => expect((await ask("/")).status).toBe(504), PATIENCE);
    program?.kill("SIGTERM");
    expect(await ended).toBe(0);
  });
});
