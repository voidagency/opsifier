import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { conflict } from "../../core/errors";
import { qualifiedName } from "../services/compile";
import type { ServiceTarget } from "../services/service";
import { type ExecOutcome, type ExecPlan, redactSecrets, runInDatabase, SUCCESS_MARKER } from "./exec";
import { type DatabaseRecord, unsealSecrets } from "./service";

/** Removing tens of gigabytes takes a slow disk a while. */
const CLEAN_UP_TIMEOUT_MS = 120_000;

const isLean = ({ spec }: DatabaseRecord): boolean => spec.database.engine === "mysql" && spec.database.lean;

/** Runs as the server's administrator, through its local socket. The password only travels in the environment. */
async function asAdministrator(
  deps: AppDeps,
  target: ServiceTarget,
  record: DatabaseRecord,
  plan: Pick<ExecPlan, "command" | "stdin">,
  timeoutMs?: number,
): Promise<ExecOutcome> {
  const { password, rootPassword } = unsealSecrets(deps, record.spec.database);
  const outcome = await runInDatabase(
    deps,
    qualifiedName(target.projectName, target.serviceName),
    { ...plan, env: [`MYSQL_PWD=${rootPassword ?? ""}`] },
    { timeoutMs },
  ).catch((error: unknown) => ({ ok: false, output: (error as Error).message, cut: true }));
  return { ...outcome, output: redactSecrets(outcome.output, [password, rootPassword ?? ""]) };
}

/** What follows the marker on its line. A client may have written warnings of its own around it. */
const answerOf = (output: string): string[] =>
  (output.slice(output.indexOf(SUCCESS_MARKER)).split("\n")[0] ?? "").split(" ").slice(1);

/**
 * A replica, or a tool that follows changes, reads the binary logs that a lean deployment ends. It would stop
 * where it is and have nothing to catch up with, so while one is connected nothing is replaced.
 */
export async function assertBinaryLogsUnread(
  deps: AppDeps,
  target: ServiceTarget,
  record: DatabaseRecord,
): Promise<void> {
  if (!isLean(record)) {
    return;
  }
  const { ok, output } = await asAdministrator(deps, target, record, {
    command: ["mysql", "--user=root", "--batch", "--skip-column-names", "--connect-timeout=10"],
    stdin: `SELECT CONCAT('${SUCCESS_MARKER} ', COUNT(*)) FROM information_schema.PROCESSLIST WHERE COMMAND LIKE 'Binlog Dump%';\n`,
  });
  // A server that doesn't answer has nobody reading from it either.
  if (ok && Number(answerOf(output)[0]) > 0) {
    throw conflict(
      "binary_logs_in_use",
      "Another server or a tool is reading this database's binary logs, so nothing was changed. Have this database keep them, or disconnect the reader and try again in a minute: MySQL takes that long to notice.",
    );
  }
}

/**
 * Once MySQL runs without binary logs it no longer knows about the ones it wrote, and nothing would ever
 * remove them. Only what its own index names goes, only in its own data folder, and only while it says that
 * it writes none: the operator's own lines may have asked for them.
 */
const CLEAN_UP = `set -eu
ask() { mysql --user=root --batch --skip-column-names --connect-timeout=10 -e "$1"; }
if [ "$(ask 'SELECT @@GLOBAL.log_bin')" != 0 ]; then
  echo '${SUCCESS_MARKER} kept'
  exit 0
fi
cd "$(ask 'SELECT @@GLOBAL.datadir')"
files=0
bytes=0
if [ -f binlog.index ]; then
  while IFS= read -r file; do
    number=\${file#./binlog.}
    case "$number" in
      "$file" | '' | *[!0-9]*) continue ;;
    esac
    [ -f "$file" ] || continue
    bytes=$((bytes + $(stat -c %s "$file")))
    files=$((files + 1))
    rm -f -- "$file"
  done < binlog.index
  rm -f -- binlog.index
fi
echo "${SUCCESS_MARKER} $files $bytes"
`;

const sizeOf = (bytes: number): string =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.ceil(bytes / 1e6)} MB`;

/** Run once the new tasks have proved they stay up: until then, the version before may have to come back. */
export async function removeUnreadBinaryLogs(
  deps: AppDeps,
  target: ServiceTarget,
  record: DatabaseRecord,
  ctx: Pick<ActionContext, "log">,
): Promise<void> {
  if (!isLean(record)) {
    return;
  }
  const { ok, output } = await asAdministrator(
    deps,
    target,
    record,
    { command: ["sh", "-c", CLEAN_UP] },
    CLEAN_UP_TIMEOUT_MS,
  );
  if (!ok) {
    ctx.log(
      `The binary logs from before are still on the volume, and the next deployment tries again: ${output.split("\n")[0] || "no answer from the database."}`,
    );
    return;
  }
  const [files = "", bytes = ""] = answerOf(output);
  if (files === "kept") {
    ctx.log(
      "This database still writes binary logs: its config file or its command asks for them, or its settings wait for a deployment.",
    );
  } else if (Number(files) > 0) {
    ctx.log(
      `Removed the binary logs from before, which nothing reads any more: ${files} file${files === "1" ? "" : "s"}, ${sizeOf(Number(bytes))}`,
    );
  }
}
