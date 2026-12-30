import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import type { Logger } from "pino";
import { runCommand } from "./bootstrap/cli";
import { PROXY_CONTAINER } from "./bootstrap/proxy-container";
import { ConfigError, loadConfig, REQUEST_TIMEOUT_MS } from "./core/config";
import { endPassages, listenOnLink } from "./core/link/server";
import { createLogger } from "./core/logger";
import { SecretsError } from "./core/secrets";
import { endAnswers } from "./features/nodes/work";
import { createRuntime, type Runtime } from "./runtime";
import { OpenConnections } from "./shutdown";

/**
 * What a request under way gets to end. The way in closes first, and stays closed until another process
 * opens it, so each second here is one more without a panel.
 */
const REQUESTS_MS = 3_000;
/** Only there for what nobody thought of: everything a stop waits for has a limit of its own. Docker gives it 20 seconds. */
const FORCED_EXIT_MS = 18_000;
/** The proxy, on the network it shares with this process. */
const PROXY = { host: PROXY_CONTAINER, port: 443 };

function closeOnSignal(open: readonly OpenConnections[], runtime: Runtime, logger: Logger): void {
  let closing = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (closing) {
      process.exit(1);
    }
    closing = true;
    logger.info({ signal }, "Shutting down");
    const startedAt = performance.now();

    const forced = setTimeout(() => {
      logger.error("Stopping took too long, so it ends here");
      process.exit(1);
    }, FORCED_EXIT_MS);
    forced.unref();

    // Open WebSockets count as connections, and so does what a node tells its panel, for as long as that one
    // listens or until the work it asked for is over: all are told first, so that they leave by themselves.
    runtime.deps.realtime.close();
    endAnswers(runtime.deps);
    const closed = open.map((connections) => connections.close(REQUESTS_MS));
    for (const { server } of open) {
      endPassages(server);
    }
    Promise.all(closed)
      .then((cut) => {
        const silent = cut.reduce((total, one) => total + one.silent, 0);
        const late = cut.reduce((total, one) => total + one.late, 0);
        const ms = Math.round(performance.now() - startedAt);
        if (late > 0) {
          logger.warn({ late, silent, ms }, "Cut what was still connected");
        } else {
          logger.info({ silent, ms }, "Nobody is connected any more");
        }
        return runtime.close();
      })
      .then(() => {
        logger.info({ ms: Math.round(performance.now() - startedAt) }, "Stopped");
        process.exit(0);
      })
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
  }) as Server;
  const open = [new OpenConnections(server)];
  server.on("error", (error) => {
    logger.fatal({ err: error }, "The server could not start");
    process.exit(1);
  });

  server.requestTimeout = REQUEST_TIMEOUT_MS;

  if (config.link === null) {
    runtime.deps.realtime.attach(server);
  } else {
    open.push(new OpenConnections(await listenOnLink(runtime, config.link.socket, PROXY)));
    logger.info({ socket: config.link.socket }, "This server is a node: its panel reaches it here");
  }
  closeOnSignal(open, runtime, logger);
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
