import type { ServerRestore } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { writeServerBackup } from "./service";

/** Says that this server is being brought back from a backup, or that it has been. */
export function markRestore(deps: AppDeps, status: ServerRestore["status"]): void {
  const at = new Date(deps.now()).toISOString();
  writeServerBackup(deps, {
    restore: {
      status,
      actionId: null,
      snapshotId: "a".repeat(64),
      snapshotTime: at,
      hostname: "old-server",
      startedAt: at,
      finishedAt: status === "running" ? null : at,
      problems: [],
    },
  });
}
