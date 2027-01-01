import { posix } from "node:path";
import {
  cloneUrlOf,
  gitHostLabel,
  repositoryLabel,
  type StudioAgent,
  type StudioRepository,
  studioBranch,
} from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { DockerDriverError } from "../../core/docker";
import { AppError, badRequest, conflict, serviceUnavailable } from "../../core/errors";
import { runInDatabase } from "../databases/exec";
import { qualifiedName } from "../services/compile";
import { DEVELOPMENT_SCRIPTS, KNOWN_FILES, KNOWN_PACKAGES, type RepositoryFacts } from "./dev-servers";
import { askRepository, findRepository, isOnGithub } from "./git-hosts";
import { GITHUB_SECRET, PLAIN_FILES, scriptPrelude } from "./git-scripts";
import { keyFor, nameOfKeyFor } from "./github-keys";
import { VERSION_MARKER } from "./version-script";

/** Copying a large repository takes a while. */
const CLONE_TIMEOUT_MS = 300_000;
const CLONE_PREFIX = "opsifier-studio-clone ";
/** Looking at one takes its last commit, without its large files. */
const LOOK_TIMEOUT_MS = 90_000;
const LOOK_PREFIX = "opsifier-studio-look ";
const DROP_TIMEOUT_MS = 60_000;
/** What a script gives up before the panel does. */
const AHEAD_MS = 10_000;
/** What a copy is made in, next to where it goes once it is whole. No project has such a name. */
const BESIDE = ".opsifier-copy-";

const capitalized = (text: string): string => text.slice(0, 1).toUpperCase() + text.slice(1);

/** Has git copy the repository to `target`, or says why it could not. */
const FETCH = `
def fetch(*how):
    credentials = ["-c", "credential.helper=", "-c", "credential.https://" + (elsewhere or "github.com") + ".helper=" + helper]
    start = ["--branch", request["branch"]] if request.get("branch") else []
    _, complaint, code = ran(["git", *credentials, "clone", "--quiet", *how, *start, "--", request["url"], target], env=env)
    if code == 0:
        return
    said = complaint.lower()
    if "remote branch" in said and "not found" in said:
        done({"ok": False, "code": "branch", "message": clean(complaint)})
    if any(sign in said for sign in ("403", "404", "not found", "authentication failed", "could not read username", "access to repository not granted")):
        done({"ok": False, "code": "no_access", "token": bool(token), "message": clean(complaint)})
    done({"ok": False, "code": "large" if starved(complaint, code) else "failed", "message": clean(complaint)})
`;

/**
 * Copies the repository into the projects folder, with the credential helper of `scriptPrelude`. It is made
 * beside, and takes its place once it is whole: one that is given up, or whose container stops, never looks like
 * a project's, and what is left of it is cleared by the first copy made an hour later or more. A
 * folder that already holds a copy of the same repository is kept, so that adding a project again goes
 * on from where it stopped. A project that gets a branch of its own (`work`) is put on it: the
 * repository's, when somebody pushed it already, or a new one from the branch that was copied, which is
 * the repository's only once the agent pushes it. A folder that was there already is only looked at: one
 * on another branch than its own, or than the one that was named for a project without any, stays on it, with
 * the work that may be waiting there, and so does one whose branch was made from another than the one asked for,
 * which its settings keep. For as long as an earlier version is shown, it is on the branch it goes back to.
 */
export const CLONE_SCRIPT = `${scriptPrelude(CLONE_PREFIX, (CLONE_TIMEOUT_MS - AHEAD_MS) / 1000)}${PLAIN_FILES}${FETCH}import shutil, tempfile, time
place = target = request["dir"]
made = None
settings = []
def git(*args):
    return subprocess.run(["git", "-C", target, *args], capture_output=True, text=True)
def goes_back_to():
    try:
        return json.loads(held(place, ".git/${VERSION_MARKER}", 4096) or "").get("branch")
    except (AttributeError, RecursionError, ValueError):
        return None
try:
    if os.path.lexists(place):
        settings = settings_of(place)
        origin = origin_of(settings)
        if origin.removesuffix("/").removesuffix(".git").lower() != request["url"].removesuffix(".git").lower():
            done({"ok": False, "code": "exists"})
    else:
        above = os.path.dirname(place)
        os.makedirs(above, exist_ok=True)
        for left in (os.path.join(above, one) for one in os.listdir(above) if one.startswith("${BESIDE}")):
            try:
                old = time.time() - os.lstat(left).st_mtime > 3600
            except OSError:
                continue
            if old:
                shutil.rmtree(left, ignore_errors=True)
        made = tempfile.mkdtemp(prefix="${BESIDE}", dir=above)
        target = os.path.join(made, "copy")
        # Its branches stay files that can be read as they stand (PLAIN_FILES), whatever this git would rather do.
        env["GIT_DEFAULT_REF_FORMAT"] = "files"
        fetch()
    if request.get("shared"):
        # The agents of this very container push with its token.
        git("config", "credential.https://github.com.helper", helper)
    branch = branch_of(target)
    made_from = None
    asked = request.get("branch")
    work = request.get("work")
    default = (held(target, ".git/refs/remotes/origin/HEAD") or "").strip().removeprefix("ref: refs/remotes/origin/")
    noted = next((value for name, value in settings if name == "opsifier.madefrom"), "")
    if work and work == default and not asked:
        done({"ok": False, "code": "same_branch"})
    wanted = work or asked
    if not made and wanted and branch != wanted:
        if branch != "HEAD" or goes_back_to() != wanted:
            # Whether it is one that projects work on as it is, rather than one that was made for a project.
            direct = branch == (asked or default) if work else not noted
            done({"ok": False, "code": "kept_branch", "branch": branch, "direct": direct})
        branch = wanted
    if work:
        made_from = asked or (branch if branch not in (work, "HEAD") else "") or default or None
        if branch != work:
            there = git("rev-parse", "--verify", "--quiet", "refs/remotes/origin/" + work).returncode == 0
            moved = git("checkout", "--quiet", "-b", work, *(["--track", "origin/" + work] if there else []))
            if moved.returncode != 0:
                done({"ok": False, "code": "work_branch", "message": clean(moved.stderr)})
            branch = work
        if re.fullmatch("[A-Za-z0-9._/][A-Za-z0-9._/-]{0,199}", noted) and ".." not in noted:
            if asked not in (None, noted):
                done({"ok": False, "code": "kept_base", "branch": noted})
            made_from = noted
        if made:
            # The agent's first push makes the branch at the repository, and its next pulls come from there.
            git("config", "push.autoSetupRemote", "true")
            if made_from:
                git("config", "opsifier.madeFrom", made_from)
    packages = {}
    try:
        manifest = json.loads(held(target, "package.json") or "")
        for field in ("dependencies", "devDependencies"):
            if isinstance(manifest.get(field), dict):
                packages.update(manifest[field])
    except Exception:
        manifest = None
    folder = request.get("folder")
    found = folder is None or os.path.isdir(os.path.join(target, folder))
    if made:
        try:
            os.rename(target, place)
        except OSError:
            # Somebody made one there in the meantime.
            done({"ok": False, "code": "exists"})
    done({"ok": True, "reused": made is None, "uid": os.getuid(), "gid": os.getgid(), "branch": branch, "madeFrom": made_from, "manifest": manifest is not None, "vite": "vite" in packages, "folder": found})
except OSError as error:
    done({"ok": False, "code": "folder" if isinstance(error, PermissionError) else "failed", "message": clean(str(error))})
finally:
    if made:
        shutil.rmtree(made, ignore_errors=True)
`;

/** Takes a copy away from where projects go: at once, whatever the time it takes to remove all of it. */
export const DROP_SCRIPT = `
import json, os, shutil, sys, tempfile
place = json.load(sys.stdin)["dir"]
made = tempfile.mkdtemp(prefix="${BESIDE}", dir=os.path.dirname(place))
os.rename(place, os.path.join(made, "copy"))
shutil.rmtree(made, ignore_errors=True)
print("opsifier-ok")
`;

export type CloneResult =
  | {
      ok: true;
      reused: boolean;
      uid: number;
      gid: number;
      branch: string;
      /** The branch the project's own one was made from. */
      madeFrom?: string | null;
      manifest: boolean;
      vite: boolean;
      /** Whether the copy has the folder its development server is to run in. */
      folder?: boolean;
    }
  | {
      ok: false;
      code:
        | "refused"
        | "unreachable"
        | "exists"
        | "branch"
        | "same_branch"
        | "work_branch"
        | "folder"
        | "late"
        | "large"
        | "failed";
      message?: string;
    }
  /**
   * The folder that was there already is on another branch than the project is to work on, or its branch was made
   * from another one than was asked for.
   */
  | {
      ok: false;
      code: "kept_branch" | "kept_base";
      branch: string;
      /** Whether a project can have that branch as the one it works on directly. */
      direct?: boolean;
      message?: string;
    }
  | { ok: false; code: "no_access"; token: boolean; message?: string };
type CloneFailure = Extract<CloneResult, { ok: false }>;
export type RepositoryCopy = Extract<CloneResult, { ok: true }>;

/** A script's verdict, from its output. Null when it printed none. */
function readVerdict<T>(prefix: string, output: string): T | null {
  const line = output
    .split("\n")
    .reverse()
    .find((one) => one.startsWith(prefix));
  if (line === undefined) {
    return null;
  }
  try {
    return JSON.parse(line.slice(prefix.length)) as T;
  } catch {
    return null;
  }
}

export const readCloneResult = (output: string): CloneResult | null =>
  readVerdict<CloneResult>(CLONE_PREFIX, output);

/**
 * Reads what a repository says of itself, without a file of it written where projects go: from a copy of
 * its last commit's lists and small files, thrown away after, or from what was committed in the project's
 * own folder (`dir`), whose git settings are left aside. It reads Git's own record of the files, never the
 * files: one that is a link leads nowhere. That record is somebody else's too, and a few KB of it can unfold
 * into more than the server has: what is read of it has a limit, and so has the memory that reading it takes.
 */
export const LOOK_SCRIPT = `${scriptPrelude(LOOK_PREFIX, (LOOK_TIMEOUT_MS - AHEAD_MS) / 1000)}${PLAIN_FILES}${FETCH}import shutil, tempfile
AWAY = {"node_modules", "bower_components", "vendor", "contrib", "libraries", "fixtures", "__tests__"}
LOCKS = {"bun.lock", "bun.lockb", "yarn.lock", "pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json"}
NODE_FILES = (".nvmrc", ".node-version")
folder_of_it = request.get("dir")
try:
    import resource
    enough = (512 if folder_of_it else 2048) * 1024 * 1024
    resource.setrlimit(resource.RLIMIT_DATA, (enough, enough))
except (ImportError, OSError, ValueError):
    pass
made = tempfile.mkdtemp(prefix="opsifier-look-")
target = os.path.join(made, "copy")
commit = "HEAD"
def git(*args, given=b""):
    said, complaint, code = ran(["git", "-C", target, *args], given, 20000000, env=dict(env, GIT_NO_LAZY_FETCH="1"))
    if starved(complaint, code):
        raise MemoryError
    return said
def above(folder):
    parts = folder.split("/") if folder else []
    return ["/".join(parts[:size]) for size in range(len(parts), -1, -1)]
def text(value, size):
    return value[:size] if isinstance(value, str) else None
try:
    if folder_of_it:
        objects = objects_of(folder_of_it)
        commit = (commit_of(folder_of_it) if objects else None) or ""
        env["GIT_ALTERNATE_OBJECT_DIRECTORIES"] = objects or ""
        ran(["git", "init", "--quiet", "--bare", *(["--object-format=sha256"] if len(commit) == 64 else []), target], env=env)
    else:
        fetch("--depth", "1", "--no-checkout", "--no-tags", "--filter=blob:limit=200k")
    branch = branch_of(folder_of_it) if folder_of_it else git("symbolic-ref", "--quiet", "--short", "HEAD").decode("utf-8", "replace").strip()
    listed = git("ls-tree", "-r", "-z", "--name-only", commit)
    # Those that stand where a package can be. The last name is left out when the limit cut it.
    named = (found[0] for found in re.finditer(rb"[^\\0]+", listed[:listed.rfind(b"\\0") + 1]))
    files = [path.decode("utf-8", "replace") for path in named if path.count(b"/") < 4 and b"\\n" not in path]
    folders = sorted((os.path.dirname(path) for path in files if os.path.basename(path) == "package.json" and path.count("/") <= 3 and not AWAY & set(path.split("/"))), key=lambda folder: (folder.count("/") + (1 if folder else 0), folder))[:40]
    around = {up for folder in folders for up in above(folder)}
    beside = {folder: [] for folder in around}
    for path in files:
        folder, name = os.path.split(path)
        if folder in beside:
            beside[folder].append(name)
    wanted = [os.path.join(folder, "package.json") for folder in folders] + [os.path.join(folder, name) for folder in sorted(around) for name in NODE_FILES if name in beside[folder]]
    def asking(paths):
        return "".join(commit + ":" + path + "\\n" for path in paths).encode()
    sizes = git("cat-file", "--batch-check=%(objecttype) %(objectsize)", given=asking(wanted)).split(b"\\n")
    small, room = [], 10000000
    for path, about in zip(wanted, sizes):
        if re.fullmatch(rb"blob [0-9]{1,6}", about) and int(about[5:]) <= room:
            small.append(path)
            room -= int(about[5:])
    said = git("cat-file", "--batch", given=asking(small))
    contents, at = {}, 0
    for path in small:
        end = said.find(b"\\n", at)
        if end < 0:
            break
        about = said[at:end].split(b" ")
        at = end + 1
        if len(about) == 3 and about[1] == b"blob" and about[2].isdigit():
            size = int(about[2])
            contents[path] = said[at:at + size].decode("utf-8", "replace")
            at += size + 1
    packages = []
    for folder in folders:
        try:
            manifest = json.loads(contents.get(os.path.join(folder, "package.json"), ""))
        except (ValueError, RecursionError):
            continue
        if not isinstance(manifest, dict):
            continue
        asked = set()
        for field in ("dependencies", "devDependencies"):
            if isinstance(manifest.get(field), dict):
                asked |= set(manifest[field])
        scripts = manifest.get("scripts") if isinstance(manifest.get("scripts"), dict) else {}
        engines = manifest.get("engines") if isinstance(manifest.get("engines"), dict) else {}
        volta = manifest.get("volta") if isinstance(manifest.get("volta"), dict) else {}
        packages.append({
            "directory": folder,
            "name": text(manifest.get("name"), 200),
            "scripts": {name: scripts[name][:500] for name in request["scripts"] if isinstance(scripts.get(name), str)},
            "uses": sorted(asked & set(request["known"])),
            "files": [name for name in sorted(beside[folder]) if re.search(request["files"], name)][:50],
            "node": text(volta.get("node"), 100) or text(engines.get("node"), 100),
            "packageManager": text(manifest.get("packageManager"), 100),
        })
    done({
        "ok": True,
        "branch": branch,
        "packages": packages,
        "locks": {folder: [name for name in sorted(names) if name in LOCKS] for folder, names in beside.items() if LOCKS & set(names)},
        "nodeFiles": {os.path.dirname(path): value.strip()[:50] for path, value in contents.items() if os.path.basename(path) in NODE_FILES},
    })
except MemoryError:
    done({"ok": False, "code": "large"})
finally:
    shutil.rmtree(made, ignore_errors=True)
`;

type LookResult = ({ ok: true } & RepositoryFacts) | CloneFailure;

export const readLookResult = (output: string): LookResult | null =>
  readVerdict<LookResult>(LOOK_PREFIX, output);

/** Why a repository's host kept it out of the copy, and what lets it in, as things stand on this server. */
function unreachableMessage(
  deps: Pick<AppDeps, "db">,
  repository: StudioRepository,
  tried: { own: boolean; keyRefused: boolean; token: boolean },
): string {
  const slug = repositoryLabel(repository);
  const key = nameOfKeyFor(deps, repository);
  if (!isOnGithub(repository)) {
    return key === null
      ? `${gitHostLabel(repository.host)} does not let everybody read ${slug}: add a key for it in the Studio's settings, that reads and writes this repository, or check its address.`
      : `${gitHostLabel(repository.host)} refused ${key} for ${slug}: give it a token that reads and writes this repository, or check its address.`;
  }
  const owner = repository.path.split("/", 1)[0];
  if (tried.keyRefused) {
    return `Neither the Studio's GitHub key for ${owner} nor the agent server's token reaches ${slug}. Give the key's token access to the repository on GitHub, with Contents in read and write, or check its address.`;
  }
  if (!tried.own) {
    // The keys serve projects with an agent server of their own: one for this owner is not used here.
    const unused =
      key === null
        ? ""
        : ` The Studio's GitHub key for ${owner} serves projects with an agent server of their own only.`;
    return tried.token
      ? `The agent server's GitHub token does not reach ${slug}. Give that token access to the repository, with Contents in read and write, or check its address.${unused}`
      : `GitHub did not let the agent server read ${slug}, and the agent server has no ${GITHUB_SECRET} secret. Give it one with Contents in read and write on the repository.${unused}`;
  }
  return tried.token
    ? `The agent server's GitHub token does not reach ${slug}. Add a GitHub key for ${owner} in the Studio's settings, or give that token access to the repository, with Contents in read and write.`
    : `GitHub did not let the agent server read ${slug}, and the Studio has no GitHub key for ${owner}. Add one in the Studio's settings, with Contents in read and write on the repository.`;
}

/** What a look prints for a repository of many packages, on one line. */
const MAX_VERDICT_CHARS = 2_000_000;

/** A script that reads a repository in the agent server's container, and what it is asked besides. */
interface RepositoryScript<T> {
  script: string;
  read: (output: string) => T | null;
  input: Record<string, unknown>;
  timeoutMs: number;
  /** What is said when the container printed no verdict. */
  silent: string;
}

/**
 * Runs it with the Studio's key for the repository, which goes on standard input, never on a command
 * line. The key serves projects with an agent server of their own only: on the shared one, the agents
 * push with the agent server's token, and the key would sit in the container they all run in.
 */
async function runForRepository<T extends { ok: true } | CloneFailure>(
  deps: AppDeps,
  agent: StudioAgent,
  repository: StudioRepository,
  own: boolean,
  run: RepositoryScript<T>,
  keyRefused = false,
): Promise<{ result: T; keyRefused: boolean }> {
  const key = own && !keyRefused ? keyFor(deps, repository) : null;
  const input = JSON.stringify({
    agentUrl: agent.url,
    keyFile: agent.keyFile,
    secret: GITHUB_SECRET,
    url: cloneUrlOf(repository),
    ...(isOnGithub(repository) ? {} : { host: repository.host, username: key?.username ?? "" }),
    ...(key === null ? {} : { token: key.token }),
    ...(own ? {} : { shared: true }),
    ...run.input,
  });
  let outcome: Awaited<ReturnType<typeof runInDatabase>>;
  try {
    outcome = await runInDatabase(
      deps,
      qualifiedName(agent.project, agent.service),
      { command: ["python3", "-c", run.script], stdin: input },
      { timeoutMs: run.timeoutMs, maxOutputChars: MAX_VERDICT_CHARS },
    );
  } catch (error) {
    if (error instanceof DockerDriverError) {
      throw conflict(
        "studio_agent_not_running",
        `The agent server's service ${agent.project}/${agent.service} is not running.`,
      );
    }
    throw error;
  }
  const result = run.read(outcome.output);
  if (result === null) {
    throw serviceUnavailable("studio_agent_unavailable", run.silent);
  }
  if (!result.ok && result.code === "no_access" && key !== null && isOnGithub(repository)) {
    // A key narrower than the agent server's token must not keep the owner's other repositories out.
    return runForRepository(deps, agent, repository, own, run, true);
  }
  return { result, keyRefused };
}

/** A project's own branch can't be the one it starts from, whether that one was named or is the repository's. */
export const notItsOwnBranch = (): AppError =>
  badRequest(
    "studio_branch_not_its_own",
    "Name another branch than the one it is made from, or have the project work on that one directly.",
    { pushTo: "Another name than the branch it is made from" },
  );

/** What kept a script out of a repository, or in its way, as whoever asked for the project reads it. */
function failureOf(
  deps: AppDeps,
  repository: StudioRepository,
  result: CloneFailure,
  {
    own,
    keyRefused,
    dir,
    branch,
    pushesTo,
  }: {
    own: boolean;
    keyRefused: boolean;
    dir: string;
    branch: string | undefined;
    pushesTo: string | null;
  },
): AppError {
  const label = repositoryLabel(repository);
  const failed = (said: string, params: Record<string, string>) =>
    new AppError(502, "studio_clone_failed", said, undefined, undefined, params);
  switch (result.code) {
    case "exists":
      return conflict(
        "studio_project_exists",
        `The projects folder already holds ${posix.basename(dir)}, which is not a copy of ${label}.`,
      );
    case "kept_branch": {
      const kept = result.branch;
      const isBranch = kept !== "HEAD" && studioBranch.safeParse(kept).success;
      // The one it starts from can't be its own as well, but it can work on that one directly.
      const [way, params] = !isBranch
        ? ["", { problem: "other" }]
        : result.direct
          ? [`, or have it work on ${kept} directly`, { branch: kept, problem: "direct" }]
          : [`, or name ${kept} as its own branch`, { branch: kept }];
      const said = `The projects folder already holds a copy of ${label}, ${
        kept === "HEAD" ? "on no branch" : isBranch ? `on the branch ${kept}` : "on another branch"
      }, and this project's changes are to go to ${pushesTo ?? branch}. Give the project another name and it gets a folder of its own${way}.`;
      return conflict("studio_folder_on_branch", said, { name: said }, params);
    }
    case "kept_base": {
      const said = `The projects folder already holds a copy of ${label}, whose branch ${pushesTo} was made from ${result.branch}. Start from that one, or give the project another name and it gets a folder of its own.`;
      return conflict("studio_folder_made_from", said, { name: said }, { branch: result.branch });
    }
    case "same_branch":
      return notItsOwnBranch();
    case "work_branch": {
      const said = `The branch ${pushesTo} could not be made in the copy of ${label}${result.message ? `: ${result.message}` : "."}`;
      return new AppError(422, "studio_branch_refused", said, { pushTo: said });
    }
    case "no_access":
      return new AppError(
        422,
        "studio_repository_unreachable",
        unreachableMessage(deps, repository, { own, keyRefused, token: result.token }),
      );
    case "branch":
      return new AppError(422, "studio_branch_missing", `${label} has no branch by that name.`);
    case "refused":
      return serviceUnavailable("studio_agent_refused", "The agent server refused the panel's key.");
    case "unreachable":
      return serviceUnavailable("studio_agent_unavailable", "The agent server could not be reached.");
    case "late":
      return failed(`Git takes too long to fetch ${label}. Try again in a moment.`, { problem: "late" });
    case "folder": {
      const detail = result.message ?? "";
      return failed(
        `The agent server may not write in the projects folder: ${detail}. Give that folder to the user its container runs as.`,
        { problem: "folder", detail },
      );
    }
    case "large":
      return failed(`Reading ${label} takes more memory than the Studio lets it.`, { problem: "large" });
    default:
      return result.message
        ? failed(`Git could not fetch ${label}: ${result.message}`, { detail: result.message })
        : failed(`Git could not fetch ${label}, and does not say why.`, { problem: "silent" });
  }
}

/** Copies the repository where projects go, or goes on with the copy that is there. */
export async function cloneInAgent(
  deps: AppDeps,
  agent: StudioAgent,
  repository: StudioRepository,
  dir: string,
  {
    branch,
    pushesTo,
    folder,
  }: { branch: string | undefined; pushesTo: string | null; folder?: string | undefined },
  own: boolean,
): Promise<RepositoryCopy> {
  const { result, keyRefused } = await runForRepository(deps, agent, repository, own, {
    script: CLONE_SCRIPT,
    read: readCloneResult,
    input: {
      dir,
      ...(branch === undefined ? {} : { branch }),
      ...(pushesTo === null ? {} : { work: pushesTo }),
      ...(folder === undefined ? {} : { folder }),
    },
    timeoutMs: CLONE_TIMEOUT_MS,
    silent: "The agent server's container did not run the copy.",
  });
  if (!result.ok) {
    throw failureOf(deps, repository, result, { own, keyRefused, dir, branch, pushesTo });
  }
  return result;
}

/**
 * Takes away the copy that a request made, once it is refused. Nobody worked there, and it would be in the way of the
 * next try: on the wrong branch, or started from it.
 */
export async function dropCopy(deps: AppDeps, agent: StudioAgent, dir: string): Promise<void> {
  const left = { dir, agent: `${agent.project}/${agent.service}` };
  try {
    const { ok, output } = await runInDatabase(
      deps,
      qualifiedName(agent.project, agent.service),
      { command: ["python3", "-c", DROP_SCRIPT], stdin: JSON.stringify({ dir }) },
      { timeoutMs: DROP_TIMEOUT_MS },
    );
    if (!ok) {
      deps.logger.warn({ ...left, output }, "The copy of a refused project could not be taken away");
    }
  } catch (err) {
    deps.logger.warn({ ...left, err }, "The copy of a refused project could not be taken away");
  }
}

/** What the repository says of itself: from a copy thrown away after, or from a project's own (`dir`). */
export async function lookInAgent(
  deps: AppDeps,
  agent: StudioAgent,
  repository: StudioRepository,
  { branch, dir }: { branch?: string | undefined; dir?: string },
  own: boolean,
): Promise<RepositoryFacts> {
  const { result, keyRefused } = await runForRepository(deps, agent, repository, own, {
    script: LOOK_SCRIPT,
    read: readLookResult,
    input: {
      scripts: DEVELOPMENT_SCRIPTS,
      known: KNOWN_PACKAGES,
      files: KNOWN_FILES,
      ...(branch === undefined ? {} : { branch }),
      // Its own folder needs no key: nothing is asked of the host.
      ...(dir === undefined ? {} : { dir, relay: true, token: "" }),
    },
    timeoutMs: LOOK_TIMEOUT_MS,
    silent: "The agent server's container did not read the repository.",
  });
  if (!result.ok) {
    throw failureOf(deps, repository, result, { own, keyRefused, dir: dir ?? "", branch, pushesTo: null });
  }
  return result;
}

/**
 * A repository on another host than GitHub, by the address its host gives it, once the panel knows that
 * the Studio's key for it reads it and may send it changes. Asked before anything is copied: the host's
 * answer to the panel says what is missing better than a copy that fails.
 */
export async function requireReachable(deps: AppDeps, asked: StudioRepository): Promise<StudioRepository> {
  const key = keyFor(deps, asked);
  const { repository, answer } = await findRepository(asked, key);
  const label = repositoryLabel(repository);
  const host = gitHostLabel(repository.host);
  const refuse = (message: string) => new AppError(422, "studio_repository_unreachable", message);
  switch (answer.kind) {
    case "open":
      break;
    case "refused":
    case "closed":
      throw refuse(unreachableMessage(deps, repository, { own: true, keyRefused: false, token: false }));
    case "moved":
      throw refuse(`${host} says ${label} is somewhere else: give the repository's new address.`);
    case "unreachable":
      throw refuse(
        `${host} could not be reached from the server${answer.why === "" ? "." : `: ${answer.why}`}`,
      );
    default:
      throw refuse(
        `${host} answered ${answer.status} for ${label}, not as a Git server does: check its address.`,
      );
  }
  if ((await askRepository(repository, "git-receive-pack", key)).kind !== "open") {
    throw new AppError(
      422,
      "studio_repository_read_only",
      key === null
        ? `Everybody can read ${label}, but the Studio also sends it what its agent changes: add a key for it in the Studio's settings, that writes to this repository.`
        : `${capitalized(nameOfKeyFor(deps, repository) ?? "")} reads ${label} but may not send it changes: give it a token that also writes.`,
    );
  }
  return repository;
}
