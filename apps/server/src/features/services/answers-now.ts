import type { ServiceDetail } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { listDomainRows } from "../service-tabs/domains/service";
import { askProxy } from "./availability";
import { qualifiedName } from "./compile";
import { findService, saveAnswering } from "./repo";
import type { ServiceTarget } from "./service";

/** How long before the same service is asked again, however many people look at it. */
const ASK_AGAIN_MS = 15_000;

/** When each service was last asked, by the database that knows it. */
const asked = new WeakMap<AppDeps["db"], Map<string, number>>();

/**
 * A program can take longer to start than its deployment waited for it, and the port of a domain can be put right
 * without deploying anything. So a service marked as not answering is asked again while somebody looks at it. They
 * don't wait for that: what they are shown the next time is right.
 */
export async function askAgain(
  deps: Pick<AppDeps, "db" | "docker" | "now">,
  target: ServiceTarget,
  { answering, status, activeAction }: Pick<ServiceDetail, "answering" | "status" | "activeAction">,
): Promise<void> {
  const { projectName, serviceName } = target;
  if (answering !== false || status !== "running" || activeAction !== null) {
    return;
  }
  const key = `${projectName}/${serviceName}`;
  const times = asked.get(deps.db) ?? new Map<string, number>();
  asked.set(deps.db, times);
  if (deps.now() - (times.get(key) ?? Number.NEGATIVE_INFINITY) < ASK_AGAIN_MS) {
    return;
  }
  times.set(key, deps.now());

  const applied = findService(deps.db, projectName, serviceName)?.applied ?? null;
  const primary = listDomainRows(deps.db, target).find((row) => row.isPrimary);
  if (primary === undefined) {
    // Its last domain is gone, as a background worker's may be: there is no port left to answer on.
    saveAnswering(deps.db, projectName, serviceName, { applied, answering: null });
  } else if (await askProxy(deps, qualifiedName(projectName, serviceName), primary.port)) {
    saveAnswering(deps.db, projectName, serviceName, { applied, answering: true });
  }
}
