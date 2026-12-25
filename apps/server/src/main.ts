import { serve } from "@hono/node-server";
import type { Logger } from "pino";
import { runCommand } from "./bootstrap/cli";
import { PROXY_CONTAINER } from "./bootstrap/proxy-container";
import { ConfigError, loadConfig, REQUEST_TIMEOUT_MS } from "./core/config";
import { endPassages, listenOnLink } from "./core/link/server";
import { createLogger } from "./core/logger";
import { SecretsError } from "./core/secrets";
import { endStreams } from "./features/nodes/engine";
import { createRuntime, type Runtime } from "./runtime";

const FORCED_EXIT_MS = 15_000;
/** The proxy, on the network it shares with this process. */
const PROXY = { host: PROXY_CONTAINER, port: 443 };

type HttpServer = ReturnType<typeof serve>;

const closed = (server: HttpServer): Promise<void> => new Promise((resolve) => server.close(() => resolve()));

function closeOnSignal(servers: readonly HttpServer[], runtime: Runtime, logger: Logger): void {
  let closing = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (closing) {
      process.exit(1);
    }
    closing = true;
    logger.info({ signal }, "Shutting down");

    const forced = setTimeout(() => process.exit(1), FORCED_EXIT_MS);
    forced.unref();

    // Open WebSockets count as connections: close() would otherwise wait for them forever. So does what
    // a node tells its panel for as long as that one listens.
    runtime.deps.realtime.close();
    endStreams(runtime.deps);
    const all = servers.map(closed);
    servers.forEach(endPassages);
    Promise.all(all)
      .then(() => runtime.close())
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        logger.error({ err: error }, "Shutdown failed");
        process.exit(1);
      });
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config);

  const runtime = createRuntime(config, { logger });
  await runtime.boot();

  const server = serve({ fetch: runtime.app.fetch, hostname: config.host, port: config.port }, (info) => {
    logger.info(
      {
        address: info.address,
        port: info.port,
        driver: config.driver,
        dataDir: config.dataDir,
        version: config.version,
      },
      "Opsifier is listening",
    );
  });
  server.on("error", (error) => {
    logger.fatal({ err: error }, "The server could not start");
    process.exit(1);
  });

  if ("requestTimeout" in server) {
    server.requestTimeout = REQUEST_TIMEOUT_MS;
  }

  const servers: HttpServer[] = [server];
  if (config.link === null) {
    runtime.deps.realtime.attach(server);
  } else {
    servers.push(await listenOnLink(runtime, config.link.socket, PROXY));
    logger.info({ socket: config.link.socket }, "This server is a node: its panel reaches it here");
  }
  closeOnSignal(servers, runtime, logger);
}

const [command, ...args] = process.argv.slice(2);
if (command !== undefined) {
  // Everything except serving: the commands of the image, such as `setup`.
  void runCommand(command, args).then((code) => process.exit(code));
} else {
  main().catch((error: unknown) => {
    if (error instanceof ConfigError || error instanceof SecretsError) {
      console.error(error.message);
    } else {
      console.error("Opsifier could not start:", error);
    }
    process.exit(1);
  });
}
