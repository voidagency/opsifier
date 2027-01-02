import type { Principal } from "../../core/auth";
import { isOneOf, type Pattern, partsOf } from "../pipeline/calls";

/**
 * All that a key of sandboxes can call. It is a closed list: what is added to the API later stays out of its reach
 * until somebody writes it here. In a project, each of them is then looked at as for any key, and the only projects
 * such a key has are the sandboxes it asked for.
 *
 * What is left out is what would let a program out of its sandbox, or have it outlive it: a port, a domain, another
 * image, a build, a repository, a schedule, a backup, and whatever shows a secret of the model.
 */
const SANDBOX_CALLS: readonly Pattern[] = [
  "GET health",
  "GET auth/identity",
  "GET sandboxes",
  "POST sandboxes",
  "GET sandboxes/*",
  "DELETE sandboxes/*",
  "GET actions/*",
  "GET projects/*",
  "GET projects/*/services/*",
  "POST projects/*/services/*/restart",
  "GET projects/*/services/*/logs/search",
  "GET projects/*/services/*/scripts",
  "GET projects/*/services/*/script-runs",
  "POST projects/*/services/*/script-runs",
  "GET projects/*/services/*/script-runs/*",
  "POST projects/*/services/*/script-runs/*/cancel",
  "GET projects/*/services/*/import",
  "POST projects/*/services/*/import/files/upload",
  "GET projects/*/services/*/tests",
  "POST projects/*/services/*/tests/runs",
  "GET projects/*/services/*/tests/runs/*",
  "GET projects/*/services/*/tests/runs/*/files/*",
  "GET projects/*/services/*/mailbox",
  "GET projects/*/services/*/mailbox/messages",
  "GET projects/*/services/*/mailbox/messages/*",
  "DELETE projects/*/services/*/mailbox/messages",
];

export function isSandboxCall(method: string, path: string): boolean {
  const parts = partsOf(path);
  return parts !== null && isOneOf(SANDBOX_CALLS, method, parts);
}

/** Whether a caller is a program that works in sandboxes and nowhere else. */
export const isSandboxKey = (principal: Principal): boolean =>
  principal.kind === "token" && principal.sandboxModels !== null;
