import type { Readable } from "node:stream";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { runBinaryExec } from "../backups/exec-stream";
import { DUMP_TIMEOUT_MS } from "../backups/run";
import { runInDatabase, SUCCESS_MARKER } from "../databases/exec";
import { describeExit, ErrorOutput } from "./error-output";

/** A folder of a volume, as the service's own container sees it. */
export interface VolumeFolder {
  /** Where the container mounts the volume. */
  mountPath: string;
  /** From the volume's own root. Empty for the root itself. */
  folder: string;
}

export interface FolderState {
  /** The `uid:gid` files are written as: whoever has the folder, or the closest one above it. */
  owner: string;
  holdsFiles: boolean;
}

const pathOf = ({ mountPath, folder }: VolumeFolder): string =>
  folder === "" ? mountPath : `${mountPath.replace(/\/+$/, "")}/${folder}`;

const ROOT = "0:0";
const REFUSALS = {
  "no-tar": "This service's image has no tar program, which unpacking files in its volume needs.",
  outside: "This folder is a link that leads out of the volume.",
  "not-a-folder": "There is a file where this folder should be.",
} as const;

/**
 * Says what is out of the ordinary about the folder: nothing means that root has it and that it is
 * empty. What the application put in the volume is only ever followed from inside its container.
 */
const LOOK = `
set -e
command -v tar >/dev/null 2>&1 || { echo no-tar; echo ${SUCCESS_MARKER}; exit 0; }
cd "$1"
volume=$(pwd -P)
near=$2
while [ ! -e "$near" ] && [ ! -L "$near" ]; do near=\${near%/*}; done
cd "$near" 2>/dev/null || { echo not-a-folder; echo ${SUCCESS_MARKER}; exit 0; }
case "$(pwd -P)/" in "$volume"/*) ;; *) echo outside; echo ${SUCCESS_MARKER}; exit 0 ;; esac
if [ "$near" = "$2" ] && [ -n "$(ls -A . | head -n 1)" ]; then echo holds-files; fi
set -- $(ls -ldn .)
echo "owner $3:$4"
echo ${SUCCESS_MARKER}
`;

/** Looks at where an archive goes, before anything is read or written. */
export async function lookAtFolder(
  deps: Pick<AppDeps, "docker">,
  service: string,
  at: VolumeFolder,
  signal?: AbortSignal,
): Promise<FolderState> {
  const { ok, output } = await runInDatabase(
    deps,
    service,
    { command: ["sh", "-c", LOOK, "sh", at.mountPath, pathOf(at)], user: ROOT },
    { signal },
  );
  signal?.throwIfAborted();
  const said = output.split("\n").map((line) => line.trim());
  if (!ok) {
    throw new Error(
      /executable file not found|no such file or directory.*\bsh\b/i.test(output)
        ? "This service's image has no shell, which unpacking files in its volume needs."
        : `Could not look into the volume: ${said.find((line) => line !== "") ?? "the container did not answer."}`,
    );
  }
  for (const [word, refusal] of Object.entries(REFUSALS)) {
    if (said.includes(word)) {
      throw new Error(refusal);
    }
  }
  return {
    owner:
      said.map((line) => /^owner (\d+:\d+)$/.exec(line)?.[1]).find((owner) => owner !== undefined) ?? ROOT,
    holdsFiles: said.includes("holds-files"),
  };
}

/**
 * A file of the same name is replaced, and every other one stays. Some versions of Docker run a command
 * without any mask, which would leave the folders made on the way open to everyone.
 */
const UNPACK = 'umask 022 && mkdir -p "$1" && exec tar -x -p -o -f - -C "$1"';

/** Only says that a date is odd, which changes nothing to the file. */
const REMARK = /time ?stamp/i;

/** Unpacks a tar stream with the container's own tar, as the owner of the folder. */
export async function unpackInFolder(
  deps: Pick<AppDeps, "docker">,
  service: string,
  at: VolumeFolder,
  owner: string,
  stream: Readable,
  ctx: Pick<ActionContext, "log">,
  signal: AbortSignal,
): Promise<void> {
  const errors = new ErrorOutput(ctx, (line) => !REMARK.test(line));
  const { exitCode, stdinFailed } = await runBinaryExec({
    docker: deps.docker,
    service,
    plan: { command: ["sh", "-c", UNPACK, "sh", pathOf(at)], user: owner },
    stdin: stream,
    onStderr: errors.add,
    signal,
    timeoutMs: DUMP_TIMEOUT_MS,
  });
  if (exitCode === null) {
    throw new Error("The connection to the service's container was lost.");
  }
  if (exitCode !== 0) {
    throw new Error(errors.first ?? describeExit("tar program", exitCode));
  }
  if (stdinFailed) {
    throw new Error("The container stopped reading before the end of the archive.");
  }
}
