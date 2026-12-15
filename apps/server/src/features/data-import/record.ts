import type { RestorePhase } from "@opsifier/contract";
import { nanoid } from "nanoid";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { insertRestore, type NewRestoreRow, type RestoreRow, updateRestore } from "../backups/repo";
import { describeFailure } from "../backups/run";
import type { ServiceTarget } from "../services/service";
import { type ImportSource, nameOf } from "./source";

/** The line an import has in its service's history, among the restores. */
export interface ImportRecord {
  row: RestoreRow;
  enter(phase: RestorePhase, change?: Partial<Pick<NewRestoreRow, "safetyBackupId">>): void;
  succeed(): void;
  /** For an import that left nothing to put back. */
  fail(error: unknown): void;
}

export function openRecord(
  deps: Pick<AppDeps, "db" | "now">,
  ctx: ActionContext,
  import_: {
    target: ServiceTarget;
    source: ImportSource;
    actorEmail: string | undefined;
  } & (
    | { kind: "database"; databaseName: string; volumeName?: undefined }
    | { kind: "volume"; volumeName: string; databaseName?: undefined }
  ),
): ImportRecord {
  const { target, source, actorEmail, kind, databaseName, volumeName } = import_;
  const row = insertRestore(deps.db, {
    id: nanoid(),
    projectName: target.projectName,
    serviceName: target.serviceName,
    kind,
    scope: kind,
    imported: true,
    storageProviderName: source.type === "stored" ? source.provider.name : "",
    sourcePath: nameOf(source),
    databaseName: databaseName ?? null,
    volumeName: volumeName ?? null,
    status: "running",
    phase: "verifying",
    actorEmail: actorEmail ?? null,
    actionId: ctx.id,
    createdAt: new Date(deps.now()),
  });
  ctx.phase("verifying");

  return {
    row,
    enter(phase, change = {}) {
      ctx.phase(phase);
      updateRestore(deps.db, row.id, { ...change, phase });
    },
    succeed() {
      updateRestore(deps.db, row.id, {
        phase: "done",
        status: "succeeded",
        finishedAt: new Date(deps.now()),
      });
    },
    fail(error) {
      updateRestore(deps.db, row.id, {
        status: ctx.signal.aborted ? "cancelled" : "failed",
        error: ctx.signal.aborted ? null : describeFailure(error),
        finishedAt: new Date(deps.now()),
      });
    },
  };
}
