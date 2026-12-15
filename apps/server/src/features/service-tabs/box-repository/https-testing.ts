import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

const git = spawnSync("git", ["--exec-path"], { encoding: "utf8" });
const BACKEND = join((git.stdout ?? "").trim(), "git-http-backend");

export const canServeHttps =
  existsSync(BACKEND) && spawnSync("openssl", ["version"], { encoding: "utf8" }).status === 0;

export interface HttpsServer {
  /** The address of a repository, by the name of its folder. */
  urlOf(name: string): string;
  /** What the client has to trust. */
  certificate: string;
  /** The user name of each request that had one. */
  users: string[];
  stop(): Promise<void>;
}

/** Hands a request to Git's own program for serving repositories, as a web server does. */
function serveGit(root: string, user: string, request: IncomingMessage, response: ServerResponse): void {
  const url = new URL(request.url ?? "/", "https://localhost");
  const early = url.pathname.startsWith("/early/");
  const backend = spawn(BACKEND, [], {
    env: {
      PATH: process.env.PATH ?? "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      REMOTE_USER: user,
      REQUEST_METHOD: request.method ?? "GET",
      PATH_INFO: early ? url.pathname.slice("/early".length) : url.pathname,
      QUERY_STRING: url.search.slice(1),
      CONTENT_TYPE: request.headers["content-type"] ?? "",
      HTTP_CONTENT_ENCODING: String(request.headers["content-encoding"] ?? ""),
      HTTP_GIT_PROTOCOL: early ? "" : String(request.headers["git-protocol"] ?? ""),
    },
  });
  request.pipe(backend.stdin);
  backend.stdin.on("error", () => {});
  const chunks: Buffer[] = [];
  backend.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  backend.once("close", () => {
    const answer = Buffer.concat(chunks);
    const end = answer.indexOf("\r\n\r\n");
    for (const line of answer.subarray(0, end).toString("latin1").split("\r\n")) {
      const [name = "", value = ""] = line.split(/:\s*/, 2);
      if (name === "Status") {
        response.statusCode = Number.parseInt(value, 10);
      } else {
        response.setHeader(name, value);
      }
    }
    response.end(answer.subarray(end + 4));
  });
}

/**
 * The folders of `root` as repositories over HTTPS, with a certificate made for the occasion. Anyone in
 * `writers` may do everything, and anyone in `readers` may only read, each with their own token. What
 * is asked of `old/…` is sent on to the repository of the same name, and `early/…` is served the way Git
 * first did, which only hands out what branches are on.
 */
export async function serveHttps(
  dir: string,
  root: string,
  accounts: { writers: Record<string, string>; readers: Record<string, string> },
): Promise<HttpsServer> {
  mkdirSync(dir, { recursive: true });
  const [key, certificate] = [join(dir, "key.pem"), join(dir, "certificate.pem")];
  execFileSync(
    "openssl",
    [
      ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost"],
      ...["-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", certificate],
    ],
    { stdio: "ignore" },
  );
  const users: string[] = [];
  const server = createServer(
    { key: readFileSync(key), cert: readFileSync(certificate) },
    (request, response) => {
      const address = request.url ?? "/";
      if (address.startsWith("/old/")) {
        response.writeHead(301, { location: address.slice("/old".length) }).end();
        return;
      }
      const basic = /^Basic (.+)$/.exec(request.headers.authorization ?? "")?.[1] ?? "";
      const given = Buffer.from(basic, "base64").toString("utf8");
      const colon = given.indexOf(":");
      const [user, token] = [given.slice(0, Math.max(colon, 0)), given.slice(colon + 1)];
      const isWriter = token !== "" && accounts.writers[user] === token;
      if (!isWriter && (token === "" || accounts.readers[user] !== token)) {
        response.writeHead(401, { "www-authenticate": 'Basic realm="Git"' }).end("Who are you?\n");
        return;
      }
      users.push(user);
      if (!isWriter && address.includes("git-receive-pack")) {
        response
          .writeHead(403, { "content-type": "text/plain" })
          .end("Write access to repository not granted.\n");
        return;
      }
      serveGit(root, user, request, response);
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    urlOf: (name) => `https://localhost:${port}/${name}`,
    certificate,
    users,
    stop: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
