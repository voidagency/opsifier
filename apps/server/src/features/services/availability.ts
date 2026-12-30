import { setTimeout as sleep } from "node:timers/promises";
import { PROXY_CONTAINER } from "../../bootstrap/proxy-container";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { runInDatabase, SUCCESS_MARKER } from "../databases/exec";
import { PROXY_SERVICE } from "../projects/network";
import { listDomainRows } from "../service-tabs/domains/service";
import { qualifiedName } from "./compile";
import type { ServiceTarget } from "./service";

const SILENT_MARKER = "opsifier-silent";
/** How many times longer a program is given to answer when it runs through an emulator. */
const EMULATED_PATIENCE = 5;

/** Run where the proxy runs, so it goes over the same network the service's traffic arrives on. */
const PROBE_SCRIPT = `command -v nc >/dev/null 2>&1 || exit 0; nc -z -w 3 "$PROBE_HOST" "$PROBE_PORT" && echo ${SUCCESS_MARKER} || echo ${SILENT_MARKER}`;

/** True or false when the proxy could tell, and null when it could not even try. */
async function askProxy(deps: Pick<AppDeps, "docker">, host: string, port: number): Promise<boolean | null> {
  try {
    // Its container, or a task of the Swarm service it still is on a server that has not moved it.
    const container = await deps.docker.inspectPlainContainer(PROXY_CONTAINER);
    const { ok, output } = await runInDatabase(deps, PROXY_SERVICE, {
      command: ["sh", "-c", PROBE_SCRIPT],
      env: [`PROBE_HOST=${host}`, `PROBE_PORT=${port}`],
      ...(container?.state === "running" ? { containerId: PROXY_CONTAINER } : {}),
    });
    return ok ? true : output.includes(SILENT_MARKER) ? false : null;
  } catch {
    return null;
  }
}

/**
 * Waits until something listens where a service's visitors are sent, for as long as it is given. It answers with
 * how long that took, and not with how it ended: whoever waits looks for themselves. Nothing is waited for when
 * the proxy can't tell.
 */
export async function untilListening(
  deps: Pick<AppDeps, "docker" | "rollout">,
  target: ServiceTarget,
  port: number,
  { signal, patienceMs, onWait }: { signal: AbortSignal; patienceMs: number; onWait: () => void },
): Promise<number> {
  const host = qualifiedName(target.projectName, target.serviceName);
  const since = performance.now();
  for (let asked = 0; ; asked += 1) {
    const listens = await askProxy(deps, host, port);
    const waitedMs = asked === 0 ? 0 : performance.now() - since;
    if (listens !== false || performance.now() - since >= patienceMs) {
      return waitedMs;
    }
    if (asked === 0) {
      onWait();
    }
    await sleep(deps.rollout.pollMs, undefined, { signal });
  }
}

/**
 * A container that started has only proved that it started. Whether anything answers on the port
 * its primary domain sends traffic to is the next thing to find out. Not answering is reported and
 * not treated as a failure: every App gets a default domain, and a background worker never answers
 * on it. Returns null when there is no domain to check, or no way to check it.
 */
export async function checkAnswering(
  deps: Pick<AppDeps, "db" | "docker" | "rollout">,
  target: ServiceTarget,
  ctx: ActionContext,
  { emulated }: { emulated: boolean },
): Promise<boolean | null> {
  const primary = listDomainRows(deps.db, target).find((row) => row.isPrimary);
  if (primary === undefined) {
    return null;
  }
  const host = qualifiedName(target.projectName, target.serviceName);
  const patienceMs = deps.rollout.stableMs * (emulated ? EMULATED_PATIENCE : 1);
  const deadline = performance.now() + patienceMs;
  for (let asked = 0; ; asked += 1) {
    const answer = await askProxy(deps, host, primary.port);
    if (answer === true) {
      ctx.log(`Answering on port ${primary.port}`);
      return true;
    }
    if (answer === null) {
      ctx.log("Could not check whether it answers: its tasks are running, and that is all this says.");
      return null;
    }
    if (performance.now() >= deadline) {
      ctx.log(
        `Its tasks are running, but nothing answers on port ${primary.port}. A started container does not prove the app works: check its logs and the port of its domain. A background worker has nothing to answer with, and can do without a domain.`,
      );
      return false;
    }
    if (emulated && asked === 0) {
      ctx.log(
        `Nothing answers on port ${primary.port} yet. It starts more slowly through an emulator, so it has up to ${Math.ceil(patienceMs / 1000)} s`,
      );
    }
    await sleep(deps.rollout.pollMs, undefined, { signal: ctx.signal });
  }
}
