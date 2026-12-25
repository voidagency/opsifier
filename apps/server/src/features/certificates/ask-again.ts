import type { AppDeps } from "../../core/context";

const ASK_AGAIN_FILE = "_ask-again.yaml";

/**
 * Has the proxy ask again for every certificate it lacks. It only does so when what it is given changes, so
 * it is given something no route uses, with the time in it. Let's Encrypt gives up for an hour on a name that
 * failed five times: this is for when something changed since, not for trying.
 *
 * The time is not left alone in there: 0.42.0 writes the file again without quotes when a server goes back
 * to it, and the proxy would take the time for a date and refuse all its files.
 */
export async function askAgain(deps: AppDeps): Promise<void> {
  await deps.proxy.writeOwnFile(ASK_AGAIN_FILE, {
    http: {
      middlewares: {
        "opsifier-asked-again": {
          headers: {
            customResponseHeaders: { "X-Opsifier-Asked": `at ${new Date(deps.now()).toISOString()}` },
          },
        },
      },
    },
  });
}
