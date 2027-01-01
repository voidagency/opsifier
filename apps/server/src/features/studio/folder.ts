import type { AppDeps } from "../../core/context";
import { DockerDriverError } from "../../core/docker";
import { conflict, serviceUnavailable } from "../../core/errors";
import { runInDatabase } from "../databases/exec";
import { qualifiedName } from "../services/compile";
import type { Model } from "./agents";
import { PLAIN_FILES, WITHIN } from "./git-scripts";

const FOLDER_PREFIX = "opsifier-studio-folder ";
const FOLDER_TIMEOUT_MS = 30_000;

/**
 * Runs in the model's container: what a project's folder holds, its remote, whether it is a
 * Vite project, as whom the agent server writes there, and which of its git settings hold a
 * credential: a user or token in a remote's address or a rewrite, an extra header, a credential file.
 * Only the settings' names come back, never their values. It also says which of the folders it is asked
 * about are none of the project's: absent, git's own, or a link that leads out of it. The request comes
 * on standard input.
 */
export const FOLDER_SCRIPT = `
import json, os, subprocess, sys
${WITHIN(FOLDER_TIMEOUT_MS / 1000 - 5, "sys.exit(1)")}
${PLAIN_FILES}
request = json.load(sys.stdin)
target = request["dir"]
settings = settings_of(target)
credentials = []
for key, value in settings:
    name = key.lower()
    if name.startswith("http.") and name.endswith(".extraheader"):
        credentials.append(key)
    elif name.startswith("remote.") or name.startswith("url."):
        if re.search(r"[a-z0-9+.-]://(?!git@)[^/@\\s]+@", key + " " + value, re.I):
            credentials.append(key)
    elif name.startswith("credential") and name.endswith("helper") and "--file" in value:
        credentials.append(key)
root = os.path.realpath(target)
def is_ours(folder):
    real = os.path.realpath(os.path.join(root, folder))
    inside = real == root or real.startswith(root + os.sep)
    return os.path.isdir(real) and inside and ".git" not in os.path.relpath(real, root).split(os.sep)
packages = {}
try:
    manifest = json.loads(held(target, "package.json") or "")
    for field in ("dependencies", "devDependencies"):
        if isinstance(manifest.get(field), dict):
            packages.update(manifest[field])
except Exception:
    pass
print(${JSON.stringify(FOLDER_PREFIX)} + json.dumps({"exists": os.path.isdir(target), "folder": os.path.isdir(os.path.join(target, request.get("folder", ""))), "origin": origin_of(settings), "uid": os.getuid(), "gid": os.getgid(), "vite": "vite" in packages, "credentials": sorted(set(credentials)), "missing": [folder for folder in request.get("folders", []) if not is_ours(folder)]}))
print("opsifier-ok")
`;

export interface FolderReport {
  exists: boolean;
  /** Whether it has the folder that was asked about, itself when none was. */
  folder: boolean;
  origin: string;
  uid: number;
  gid: number;
  vite: boolean;
  /** The names of the git settings that hold a credential. */
  credentials: string[];
  /** The folders that were asked about and are none of the project's. */
  missing: string[];
}

export function readFolderReport(output: string): FolderReport | null {
  const line = output
    .split("\n")
    .reverse()
    .find((one) => one.startsWith(FOLDER_PREFIX));
  if (line === undefined) {
    return null;
  }
  try {
    const report = JSON.parse(line.slice(FOLDER_PREFIX.length)) as FolderReport;
    const listed = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
    return { ...report, credentials: listed(report.credentials), missing: listed(report.missing) };
  } catch {
    return null;
  }
}

/** What a project's folder holds, looked at from inside the model's container. */
export async function inspectFolder(
  deps: AppDeps,
  model: Model,
  dir: string,
  folder = "",
  folders: readonly string[] = [],
): Promise<FolderReport> {
  let outcome: Awaited<ReturnType<typeof runInDatabase>>;
  try {
    outcome = await runInDatabase(
      deps,
      qualifiedName(model.agent.project, model.agent.service),
      { command: ["python3", "-c", FOLDER_SCRIPT], stdin: JSON.stringify({ dir, folder, folders }) },
      { timeoutMs: FOLDER_TIMEOUT_MS },
    );
  } catch (error) {
    if (error instanceof DockerDriverError) {
      throw conflict(
        "studio_agent_not_running",
        `The agent server's service ${model.agent.project}/${model.agent.service} is not running.`,
      );
    }
    throw error;
  }
  const report = outcome.ok ? readFolderReport(outcome.output) : null;
  if (report === null) {
    throw serviceUnavailable(
      "studio_agent_unavailable",
      "The agent server's container did not look at the folder.",
    );
  }
  return report;
}

/**
 * A folder whose git settings hold a credential is refused: the project's own agent server would read
 * it, and reach the Git host with it rather than through the panel.
 */
export function requireNoCredentials(report: FolderReport, dir: string): void {
  if (report.credentials.length > 0) {
    throw conflict(
      "studio_folder_credentials",
      `The git settings of ${dir} hold a credential (${report.credentials.join(", ")}): remove it, then try again. A project's own agent server reaches its repository through the panel only.`,
    );
  }
}
