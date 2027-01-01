/**
 * The program of a preview that runs something else than the Studio's own Vite: it installs the project's
 * packages when what asks for them changed, runs the development server the project was given, and stands
 * in front of it. That last part is what the Studio calls the window: a development server is made for one
 * developer on their own computer, and the window lets it be seen from the panel, whichever it is.
 *
 * - It adds the panel's inspector to every page a browser opens, as the page comes, and lifts what would
 *   keep a page out of the Studio's frame.
 * - Some development servers answer only to the computer they run on. The window tells them so for their
 *   own files and their reload connection, when the page that asks is one of the site's own.
 * - While packages are installed, or the server starts again, it says so in a page that loads again by
 *   itself. It answers 504 then: the panel's proxy has pages of its own for 502 and 503.
 * - When packages can't be installed, or the server stops, the window stays open and says why, with the last
 *   lines of what was printed: whoever looks may have no way to the service's logs, and the agent, which may
 *   have caused it, reads them there. It is tried again when the packages asked for change, or while someone
 *   looks: a preview nobody looks at does nothing.
 *
 * It reads its settings from the variables that `previewEnv` writes. With `OPSIFIER_STUDIO_TARGET`, there
 * is no server to run: it is the window alone, in front of a service that runs next to it.
 *
 * The text is raw and is written to the image as it is: it has no backtick, and no dollar sign followed by
 * a brace, which a template literal would read as its own.
 */
export const PREVIEW_PROGRAM = String.raw`// Opsifier Studio: a project's development server, and the window people see it through.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { constants, hostname } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pipeline, Transform } from "node:stream";
import zlib from "node:zlib";

const env = process.env;
const ROOT = env.OPSIFIER_STUDIO_ROOT || "/app";
const FOLDER = env.OPSIFIER_STUDIO_DIRECTORY || "";
const DIRECTORY = join(ROOT, FOLDER);
// The window's own port, then those at which the rest of its project asked for the service whose place it took.
const LISTEN = (env.OPSIFIER_STUDIO_LISTEN || "80").split(",").map(Number);
const PORT = Number(env.OPSIFIER_STUDIO_PORT || 3000);
const HOST = env.OPSIFIER_STUDIO_HOST || "";
const TARGET = env.OPSIFIER_STUDIO_TARGET || "";
const INSPECTOR = env.OPSIFIER_STUDIO_INSPECTOR_URL || "";
const LOOK_EVERY_MS = 250;
const SAY_EVERY_MS = 60000;
const STOP_GRACE_MS = 8000;
/** How long before another try, twice as long each time, for a server that did not last. */
const TRY_AGAIN_MS = Number(env.OPSIFIER_STUDIO_TRY_AGAIN_MS || 5000);
const TRY_AGAIN_AT_MOST_MS = 60000;
const LASTED_MS = 60000;
/** How long the other servers of a command have to come to their ports, once the first one answers. */
const SETTLE_MS = Number(env.OPSIFIER_STUDIO_SETTLE_MS || 10000);
const PRINTED_CHARS = 6000;
const PRINTED_LINES = 25;

const say = (text) => console.log("[studio] " + text);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// What runs, and what the window says meanwhile.

let phase = "start";
let running = null;
let stopping = false;
/** What went wrong last: which words say it, and the exit code. Null while something is under way. */
let trouble = null;
/** When someone last asked for a page that was not there. */
let lookedAt = 0;

// The end of what the last command printed, which a page may show to whoever the preview is shared with:
// without the values of the variables whose name says they are secret, nor the password of an address.
let printed = "";
const SECRETS = Object.entries(env)
  .flatMap(([name, value]) => [
    ...(/SECRET|TOKEN|PASS|PWD|KEY|SALT|CREDENTIAL|DSN|_URI$|DATABASE_URL/i.test(name) ? [value] : []),
    ...passwordsIn(value),
  ])
  .filter((value) => value.length > 5)
  .sort((a, b) => b.length - a.length);

/** The password in scheme://user:password@host, as it is written there and as the server has it. */
function passwordsIn(value) {
  const password = (/^[a-z][a-z0-9+.-]*:\/\/[^\/\s:@]*:(.+)@[^@]*$/i.exec(value) || [])[1];
  try {
    return password === undefined ? [] : [password, decodeURIComponent(password)];
  } catch {
    return [password];
  }
}

function lastLines() {
  let text = printed.replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, "").replace(/\r(?!\n)/g, "\n");
  for (const secret of SECRETS) {
    text = text.split(secret).join("***");
  }
  text = text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\/\s@]+@/gi, "$1***@");
  return text.split("\n").map((line) => line.trimEnd()).filter((line) => line !== "").slice(-PRINTED_LINES).join("\n");
}

function bins() {
  const found = [];
  for (let at = DIRECTORY; ; at = dirname(at)) {
    found.push(join(at, "node_modules", ".bin"));
    if (at === ROOT || at === dirname(at)) {
      return [...found, env.PATH || ""].join(delimiter);
    }
  }
}

const childEnv = {
  ...env,
  PATH: bins(),
  PORT: String(PORT),
  // Docker puts the container's own name there, which some servers take for the only address to answer at.
  HOSTNAME: env.HOSTNAME && env.HOSTNAME !== hostname() ? env.HOSTNAME : "0.0.0.0",
  NODE_ENV: "development",
  // Nobody sits in front of this server: it opens no browser and asks nothing.
  BROWSER: "none",
  // A package's Git hooks would run on what the project's agent commits.
  HUSKY: "0",
  COREPACK_ENABLE_AUTO_PIN: "0",
  COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
  NEXT_TELEMETRY_DISABLED: "1",
  DO_NOT_TRACK: "1",
};

/** Runs a line of shell in a group of its own, so that stopping it stops all it started. */
function run(command, cwd) {
  return new Promise((resolve) => {
    printed = "";
    const child = spawn("sh", ["-c", command], { cwd, env: childEnv, stdio: ["ignore", "pipe", "pipe"], detached: true });
    running = child;
    for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      from.setEncoding("utf8");
      from.on("data", (text) => {
        to.write(text);
        printed = (printed + text).slice(-PRINTED_CHARS);
      });
    }
    let ended = null;
    const end = (code) => {
      if (ended === null) {
        ended = code;
        // What it started may still run, and hold its port: nothing of it stays.
        signalAll("SIGKILL");
        running = null;
        resolve(code);
      }
    };
    child.on("error", (error) => {
      printed += "Could not run it: " + error.message + "\n";
      say("Could not run it: " + error.message);
      end(127);
    });
    // Once its last words are read, or soon after: what it left behind may keep them open.
    const codeOf = (code, signal) => (code === null ? 128 + (constants.signals[signal] || 0) : code);
    child.on("exit", (code, signal) => setTimeout(() => end(codeOf(code, signal)), 200));
    child.on("close", (code, signal) => end(codeOf(code, signal)));
  });
}

function signalAll(signal) {
  if (running !== null && running.pid !== undefined) {
    try {
      process.kill(-running.pid, signal);
    } catch {
      // It ended meanwhile.
    }
  }
}

function stop() {
  if (stopping) {
    return;
  }
  stopping = true;
  if (running === null) {
    process.exit(0);
  }
  signalAll("SIGTERM");
  setTimeout(() => {
    signalAll("SIGKILL");
    process.exit(0);
  }, STOP_GRACE_MS);
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

// The project's packages. Nothing here writes a lockfile: a preview leaves no change in the repository.

const LOCKS = [
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["yarn.lock", "yarn"],
  ["pnpm-lock.yaml", "pnpm"],
  ["package-lock.json", "npm"],
  ["npm-shrinkwrap.json", "npm"],
];
const INSTALLS = {
  bun: "bun install --no-save",
  yarn: "yarn install --pure-lockfile --non-interactive",
  yarnModern: "yarn install --immutable",
  pnpm: "pnpm install --frozen-lockfile",
  npm: "npm ci --no-audit --no-fund || npm install --no-save --no-package-lock --no-audit --no-fund",
};

const read = (path) => {
  try {
    return readFileSync(path);
  } catch {
    return Buffer.alloc(0);
  }
};
const manifest = (at) => {
  try {
    return JSON.parse(read(join(at, "package.json")).toString()) || {};
  } catch {
    return {};
  }
};

/** Packages are installed where the nearest lockfile is: the server's own folder, or one above it. */
function findLock() {
  for (let at = DIRECTORY; ; at = dirname(at)) {
    const here = LOCKS.filter(([name]) => existsSync(join(at, name)));
    if (here.length > 0) {
      const named = String(manifest(at).packageManager || "").split("@")[0];
      const [name, tool] = here.find(([, tool]) => tool === named) || here[0];
      return { at, name, tool };
    }
    if (at === ROOT || at === dirname(at)) {
      return { at: DIRECTORY, name: null, tool: "bun" };
    }
  }
}

function installLine({ at, name, tool }) {
  if (tool !== "yarn") {
    return INSTALLS[tool];
  }
  const modern =
    /^yarn@(?!1\.|0\.)/.test(String(manifest(at).packageManager || "")) ||
    existsSync(join(at, ".yarnrc.yml")) ||
    read(join(at, name)).includes("__metadata:");
  return modern ? INSTALLS.yarnModern : INSTALLS.yarn;
}

/** The packages the project asks for: where, with which line, and a digest of the files that say so. */
function packages() {
  const lock = findLock();
  const line = env.OPSIFIER_STUDIO_INSTALL || installLine(lock);
  const asked = createHash("sha256").update(process.version.split(".")[0] + process.arch + line);
  for (const path of [join(lock.at, lock.name || "package.json"), join(lock.at, "package.json"), join(DIRECTORY, "package.json")]) {
    asked.update(read(path)).update("\0");
  }
  return { at: lock.at, line, digest: asked.digest("hex") };
}

/** Installs them when they changed. Answers the exit code, 0 when there was nothing to do. */
async function install() {
  if (!existsSync(join(DIRECTORY, "package.json"))) {
    return 0;
  }
  const { at, line, digest } = packages();
  const stamp = join(at, "node_modules", ".opsifier-studio");
  if (read(stamp).toString() === digest) {
    say("The packages are those the project asks for.");
    return 0;
  }
  phase = "install";
  say("Installing the project's packages: " + line);
  const code = await run(line, at);
  if (stopping) {
    return code;
  }
  if (code !== 0) {
    console.error("[studio] The packages could not be installed (exit code " + code + "): " + line);
    return code;
  }
  try {
    writeFileSync(stamp, digest);
  } catch {
    // Packages kept somewhere else than in node_modules: they are looked at again at the next start.
  }
  return 0;
}

// The server behind the window: where it answers, once it does.

let found = null;
let looking = false;
/** Whether the command answered since it was started last. */
let answered = false;
/** Whether it may keep to a port of its own, whatever it is given: it starts before the window takes them all. */
let insists = false;
/** How many times it ended. */
let ends = 0;

/** At the port it is given, or at one that the window left to it. */
function behind() {
  const ports = [PORT, ...LISTEN.slice(1).filter((port) => !windows.has(port))];
  return TARGET === "" ? ports.flatMap((port) => ["127.0.0.1", "::1"].map((host) => ({ host, port }))) : [aim(TARGET)];
}

function aim(address) {
  const url = new URL("http://" + address);
  return { host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || 80) };
}

function answers(at) {
  return new Promise((resolve) => {
    const socket = net.connect(at);
    const done = (yes) => {
      socket.destroy();
      resolve(yes);
    };
    socket.setTimeout(2000, () => done(false));
    socket.on("connect", () => done(true));
    socket.on("error", () => done(false));
  });
}

async function look() {
  if (looking) {
    return;
  }
  looking = true;
  let said = Date.now();
  for (;;) {
    for (const at of behind()) {
      if (await answers(at)) {
        found = at;
        looking = false;
        answered = true;
        if (insists) {
          takeTheRest(ends);
        }
        say(TARGET === "" ? "The development server answers." : "The site answers.");
        return;
      }
    }
    if (trouble === null && Date.now() - said > SAY_EVERY_MS) {
      said = Date.now();
      say(
        TARGET === ""
          ? "Nothing answers on port " + PORT + " yet: the command has to listen on it, which $PORT gives it."
          : "Nothing answers at " + TARGET + " yet.",
      );
    }
    await wait(LOOK_EVERY_MS);
  }
}

// The window.

const HOP_BY_HOP = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "upgrade"];

function withoutHops(given) {
  const headers = { ...given };
  for (const name of [...HOP_BY_HOP, ...String(given.connection || "").toLowerCase().split(/\s*,\s*/)]) {
    delete headers[name];
  }
  return headers;
}

/** The host of an address, or null when it is none. */
function hostOf(address) {
  try {
    return new URL(address).host;
  } catch {
    return null;
  }
}

/** Whether a browser opens this as a page, rather than a script of a page asking for a piece of one. */
function opensPage(request) {
  if (request.method !== "GET") {
    return false;
  }
  const wants = request.headers["sec-fetch-dest"];
  return wants === undefined
    ? /\btext\/html\b/i.test(request.headers.accept || "")
    : /^(document|iframe|frame)$/.test(wants);
}

function headersFor(request, reloads, at) {
  const headers = withoutHops(request.headers);
  delete headers.expect;
  const { host, origin } = request.headers;
  const own = origin !== undefined && host !== undefined && hostOf(origin) === host;
  if (HOST !== "") {
    // The site goes by a name of its own: it hears of no other.
    const scheme = String(headers["x-forwarded-proto"] || "http").split(",")[0].trim();
    headers.host = HOST;
    headers["x-forwarded-host"] = HOST;
    if (own) {
      headers.origin = scheme + "://" + HOST;
    }
    if (headers.referer !== undefined && hostOf(headers.referer) === host) {
      const from = new URL(headers.referer);
      headers.referer = scheme + "://" + HOST + from.pathname + from.search;
    }
  }
  if (own && TARGET === "" && (reloads || /\/[_@]/.test(request.url.split("?")[0]))) {
    // Its own files and its reload connection, asked for by one of its own pages: it gives them to the
    // computer it runs on only, which is where the window is.
    headers.origin = "http://localhost:" + at.port;
  }
  return headers;
}

/**
 * Lets the panel show the page and add its inspector, whatever the page's own rules on what may frame it
 * and what scripts it takes. The page's other rules stay. Answers the word its scripts are known by.
 */
function openUp(headers) {
  delete headers["x-frame-options"];
  const given = headers["content-security-policy"];
  if (given === undefined) {
    return "";
  }
  const panel = hostOf(INSPECTOR) === null ? "" : " " + new URL(INSPECTOR).origin;
  let word = "";
  const policies = String(given).split(",").map((policy) => {
    const rules = policy.split(";").map((rule) => rule.trim()).filter((rule) => rule !== "" && !/^frame-ancestors(\s|$)/i.test(rule));
    const scripts = rules.filter((rule) => /^script-src(-elem)?(\s|$)/i.test(rule));
    if (scripts.length === 0) {
      const all = rules.find((rule) => /^default-src(\s|$)/i.test(rule));
      if (all !== undefined) {
        const own = all.replace(/^default-src/i, "script-src");
        rules.push(own);
        scripts.push(own);
      }
    }
    word = word || (/'nonce-([A-Za-z0-9+\/_=-]+)'/.exec(scripts.join(" ")) || [])[1] || "";
    return rules.map((rule) => (scripts.includes(rule) ? rule.replace(/\s+'none'/gi, "") + panel : rule)).join("; ");
  });
  const kept = policies.filter((policy) => policy !== "");
  if (kept.length === 0) {
    delete headers["content-security-policy"];
  } else {
    headers["content-security-policy"] = kept.join(", ");
  }
  return word;
}

const escaped = (text) => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const inspector = (word) =>
  INSPECTOR === "" ? "" : '<script async src="' + escaped(INSPECTOR) + '"' + (word === "" ? "" : ' nonce="' + word + '"') + "></script>";

/** How much of a page is looked through for the end of its head. */
const LOOKED_THROUGH = 1024 * 1024;

/** Adds the tag at the end of the page's head, as the page comes. What is no whole page stays as it is. */
function adding(tag) {
  let held = "";
  let seen = 0;
  let done = tag === "";
  return new Transform({
    transform(chunk, _encoding, next) {
      if (done) {
        next(null, chunk);
        return;
      }
      // One character for one byte: whatever the page's letters are, they go out as they came.
      held += chunk.toString("latin1");
      const end = /<\/head\s*>|<body[\s>]/i.exec(held);
      let out = held;
      if (end !== null) {
        out = held.slice(0, end.index) + tag + held.slice(end.index);
        done = true;
      } else if (seen + held.length > LOOKED_THROUGH) {
        done = true;
      } else {
        // What may be the start of either waits for the rest.
        const start = held.lastIndexOf("<");
        out = start === -1 || held.length - start > 32 ? held : held.slice(0, start);
      }
      seen += out.length;
      held = done ? "" : held.slice(out.length);
      next(null, Buffer.from(out, "latin1"));
    },
    flush(next) {
      next(null, Buffer.from(held, "latin1"));
    },
  });
}

const DECODERS = { gzip: zlib.createGunzip, "x-gzip": zlib.createGunzip, br: zlib.createBrotliDecompress, deflate: zlib.createInflate };

const WORDS = {
  en: {
    title: "The preview is getting ready", install: "Installing the project's packages. The first time takes a few minutes.", start: "The development server is starting.", site: "The site does not answer yet.",
    failed: "The preview did not start", again: "It is tried again by itself while this page is open.",
    noPackages: "The project's packages could not be installed (exit code CODE).", ended: "The development server stopped (exit code CODE).", noFolder: "The project has no folder FOLDER at the moment.", noMemory: "It may have used all the memory its service is given.",
  },
  fr: {
    title: "L'aperçu se prépare", install: "Installation des paquets du projet. La première fois prend quelques minutes.", start: "Le serveur de développement démarre.", site: "Le site ne répond pas encore.",
    failed: "L'aperçu n'a pas démarré", again: "Un nouvel essai se fait tout seul tant que cette page est ouverte.",
    noPackages: "Les paquets du projet n'ont pas pu être installés (code de sortie CODE).", ended: "Le serveur de développement s'est arrêté (code de sortie CODE).", noFolder: "Le projet n'a pas de dossier FOLDER en ce moment.", noMemory: "Il a peut-être pris toute la mémoire donnée à son service.",
  },
};

function notYet(request, response) {
  request.resume();
  lookedAt = Date.now();
  const language = /^\s*fr\b/i.test(request.headers["accept-language"] || "") ? "fr" : "en";
  const words = WORDS[language];
  const title = trouble === null ? words.title : words.failed;
  const why = trouble === null
    ? TARGET !== "" ? words.site : phase === "install" ? words.install : words.start
    : [words[trouble.what].replace("CODE", trouble.code).replace("FOLDER", FOLDER), ...(trouble.code === 137 ? [words.noMemory] : []), words.again].join(" ");
  const lines = trouble === null || trouble.what === "noFolder" ? "" : lastLines();
  const page = opensPage(request);
  const body = page
    ? '<!doctype html><html lang="' + language + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="3"><title>' + title +
      "</title><style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;box-sizing:border-box;display:grid;place-content:center;font:15px/1.5 system-ui,sans-serif;text-align:center;padding:24px}main{min-width:0;max-width:760px}h1{font-size:17px;margin:0 0 6px}p{margin:0;opacity:.7}pre{margin:18px 0 0;padding:12px 14px;border:1px solid color-mix(in srgb,currentColor 20%,transparent);border-radius:8px;text-align:left;font:12px/1.5 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere}</style></head><body><main><h1>" +
      title + "</h1><p>" + escaped(why) + "</p>" + (lines === "" ? "" : "<pre>" + escaped(lines) + "</pre>") + "</main></body></html>"
    : title + ". " + why + "\n" + (lines === "" ? "" : "\n" + lines + "\n");
  response.writeHead(504, {
    "content-type": (page ? "text/html" : "text/plain") + "; charset=utf-8",
    "cache-control": "no-store",
    "retry-after": "3",
    "content-length": Buffer.byteLength(body),
  });
  response.end(request.method === "HEAD" ? undefined : body);
}

/** The server went away: the window looks for it again. */
function lost(at) {
  if (found === at) {
    found = null;
    look();
  }
}

function pass(request, response) {
  const at = found;
  if (at === null) {
    notYet(request, response);
    return;
  }
  const page = opensPage(request);
  const headers = headersFor(request, false, at);
  if (page) {
    headers["accept-encoding"] = "identity";
  }
  const onward = http.request({ ...at, method: request.method, path: request.url, headers, agent: false });
  onward.on("response", (answer) => {
    const back = withoutHops(answer.headers);
    delete back["transfer-encoding"];
    const word = openUp(back);
    if (HOST !== "" && back.location !== undefined) {
      const named = hostOf(back.location);
      if (named !== null && named.replace(/:\d+$/, "") === HOST.replace(/:\d+$/, "")) {
        const to = new URL(back.location);
        back.location = to.pathname + to.search + to.hash;
      }
    }
    const through = [];
    if (page && /^\s*text\/html\b/i.test(back["content-type"] || "") && answer.statusCode !== 204 && answer.statusCode !== 304) {
      const packed = String(back["content-encoding"] || "identity").toLowerCase();
      if (packed === "identity" || DECODERS[packed] !== undefined) {
        if (packed !== "identity") {
          through.push(DECODERS[packed]());
        }
        delete back["content-encoding"];
        delete back["content-length"];
        through.push(adding(inspector(word)));
      }
    }
    response.writeHead(answer.statusCode, answer.statusMessage, back);
    // A page may take long to end: its first part goes to the browser at once.
    response.flushHeaders();
    pipeline(answer, ...through, response, () => {});
  });
  onward.on("error", (error) => {
    if (error.code === "ECONNREFUSED") {
      lost(at);
    }
    if (response.headersSent) {
      response.destroy();
    } else {
      notYet(request, response);
    }
  });
  response.on("close", () => onward.destroy());
  request.pipe(onward);
}

function passConnection(request, socket, head) {
  const at = found;
  socket.on("error", () => socket.destroy());
  if (at === null) {
    socket.end("HTTP/1.1 504 Gateway Timeout\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    return;
  }
  const onward = net.connect(at);
  onward.on("error", (error) => {
    if (error.code === "ECONNREFUSED") {
      lost(at);
    }
    socket.destroy();
  });
  onward.on("close", () => socket.destroy());
  socket.on("close", () => onward.destroy());
  onward.on("connect", () => {
    const headers = { ...headersFor(request, true, at), connection: "Upgrade", upgrade: request.headers.upgrade };
    onward.write(
      request.method + " " + request.url + " HTTP/1.1\r\n" +
        Object.entries(headers).map(([name, value]) => name + ": " + value + "\r\n").join("") + "\r\n",
      "latin1",
    );
    onward.write(head);
    onward.setNoDelay(true);
    socket.setNoDelay(true);
    onward.pipe(socket);
    socket.pipe(onward);
  });
}

/** Those that are open, by their ports. */
const windows = new Map();

function openWindow(port) {
  if (windows.has(port)) {
    return;
  }
  const window = http.createServer({ requestTimeout: 0, keepAliveTimeout: 125000, headersTimeout: 130000 }, pass);
  windows.set(port, window);
  window.on("upgrade", passConnection);
  window.on("error", (error) => {
    if (windows.get(port) === window) {
      windows.delete(port);
    }
    console.error("[studio] The window could not open: " + error.message);
    if (port === LISTEN[0]) {
      process.exit(1);
    }
  });
  window.listen(port);
}

function closeWindow(port) {
  windows.get(port)?.close();
  windows.delete(port);
}

/** Opens the window at the ports that were left to the command, but for those where one of its servers came. */
async function takeTheRest(since) {
  for (const until = Date.now() + SETTLE_MS; ; await wait(LOOK_EVERY_MS)) {
    const left = [];
    for (const port of LISTEN.filter((port) => !windows.has(port))) {
      const there = await Promise.all(["127.0.0.1", "::1"].map((host) => answers({ host, port })));
      if (!there.includes(true)) {
        left.push(port);
      }
    }
    if (since !== ends) {
      return;
    }
    if (left.length === 0 || Date.now() >= until) {
      left.forEach(openWindow);
      insists = LISTEN.some((port) => !windows.has(port));
      return;
    }
  }
}

/** Installs, then runs the server until it ends. Answers what went wrong. */
async function serve() {
  if (!existsSync(DIRECTORY)) {
    console.error("[studio] The project has no folder " + FOLDER + ".");
    return { what: "noFolder", code: 66 };
  }
  const installed = await install();
  if (installed !== 0) {
    return { what: "noPackages", code: installed };
  }
  phase = "start";
  answered = false;
  if (insists) {
    LISTEN.slice(1).forEach(closeWindow);
  }
  say("Starting: " + (env.OPSIFIER_STUDIO_COMMAND || "nothing"));
  look();
  const code = await run(env.OPSIFIER_STUDIO_COMMAND || "exit 64", DIRECTORY);
  if (!stopping) {
    console.error("[studio] The development server ended by itself (exit code " + code + ").");
  }
  return { what: "ended", code };
}

/** Waits for a reason to try again. True when it is other packages than those that were asked for. */
async function reasonToTryAgain(pause) {
  const since = Date.now();
  const before = packages().digest;
  for (let turn = 1; ; turn += 1) {
    await wait(LOOK_EVERY_MS);
    if (turn % 8 === 0 && packages().digest !== before) {
      return true;
    }
    if (lookedAt > since && Date.now() - since >= pause) {
      return false;
    }
  }
}

LISTEN.forEach(openWindow);
if (TARGET !== "") {
  look();
} else {
  for (let pause = TRY_AGAIN_MS; ; ) {
    const begun = Date.now();
    trouble = null;
    const wrong = await serve();
    ends += 1;
    if (stopping) {
      process.exit(0);
    }
    found = null;
    if (wrong.what === "ended" && !answered && !insists && LISTEN.length > 1) {
      // It may keep to a port that the window holds for the rest of the project.
      insists = true;
      say("It never answered: once more, with the ports the rest of the project asks for left to it.");
      continue;
    }
    trouble = wrong;
    LISTEN.forEach(openWindow);
    const lasted = Date.now() - begun > LASTED_MS && wrong.what === "ended";
    const others = await reasonToTryAgain(lasted ? TRY_AGAIN_MS : pause);
    pause = lasted || others ? TRY_AGAIN_MS : Math.min(pause * 2, TRY_AGAIN_AT_MOST_MS);
  }
}
`;
