import { setTimeout as sleep } from "node:timers/promises";
import { MAIN_NODE } from "@opsifier/contract";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { LINK_PREFIX, linkMissingCertificates } from "../../core/link/protocol";
import { askAgain } from "../certificates/ask-again";
import { withoutCertificate } from "../domains/service";
import { nodesOf } from "../nodes/manager";
import { findNodeByName } from "../nodes/repo";
import { dnsAccountsOf } from "./accounts";

const NODE_TIMEOUT_MS = 20_000;

export interface CertificateDesk {
  /** Asks for the certificates these hosts lack, and waits for them. Throws when one doesn't come. */
  obtain(hosts: readonly string[], ctx: Pick<ActionContext, "log" | "signal">): Promise<void>;
}

/** Has the proxy a name leads to ask for it, now that it does. */
export function certificateDesk(deps: AppDeps, server: string): CertificateDesk {
  /** Which are still missing, once asked for again when `ask` says so. */
  const missing = async (hosts: readonly string[], ask: boolean): Promise<string[]> => {
    if (server === MAIN_NODE) {
      const without = await withoutCertificate(deps, hosts);
      if (ask && without.length > 0) {
        await askAgain(deps);
      }
      return without;
    }
    const node = findNodeByName(deps.db, server);
    if (node === undefined) {
      return [...hosts];
    }
    const { hosts: without } = await nodesOf(deps)
      .reach(node)
      .client.json(linkMissingCertificates, {
        method: "POST",
        path: `${LINK_PREFIX}/certificates`,
        body: { hosts, ask },
        timeoutMs: NODE_TIMEOUT_MS,
      });
    return without;
  };

  return {
    async obtain(hosts, ctx) {
      if (deps.docker.kind === "fake") {
        ctx.log("The simulated proxy asks for no certificate.");
        return;
      }
      const { askEveryMs, certificateAskedAtMs, certificateLimitMs } = dnsAccountsOf(deps).timing;
      const startedAt = performance.now();
      const asks = [...certificateAskedAtMs];
      let left = [...hosts];
      while (true) {
        const elapsed = performance.now() - startedAt;
        const ask = asks[0] !== undefined && elapsed >= asks[0];
        if (ask) {
          asks.shift();
        }
        left = await missing(left, ask);
        if (left.length === 0) {
          ctx.log(
            hosts.length === 1
              ? "Its certificate is there."
              : `Their ${hosts.length} certificates are there.`,
          );
          return;
        }
        if (elapsed >= certificateLimitMs) {
          break;
        }
        if (ask) {
          ctx.log(`Asked for the certificate of ${left.join(", ")}.`);
        }
        await sleep(askEveryMs, undefined, { signal: ctx.signal });
      }
      throw new Error(
        `${left.join(", ")} ${left.length === 1 ? "leads" : "lead"} here, but no certificate came. Until one does, browsers warn whoever visits. The proxy's log says why.`,
      );
    },
  };
}
