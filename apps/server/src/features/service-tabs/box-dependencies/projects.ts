import { BOX_WORKSPACE_PATH, type DependencyManager, workspaceFolder } from "@opsifier/contract";
import { z } from "zod";
import type { AppDeps } from "../../../core/context";
import { runInWorkspace } from "../../box/workspace-run";
import type { ServiceTarget } from "../../services/service";
import { composer } from "./composer";
import type { Manager } from "./manager";
import { namedManager, PACKAGE_JSON } from "./manifest";
import { npm } from "./npm";
import { pnpm } from "./pnpm";
import { jsonIn, reasonOf } from "./text";
import { yarn } from "./yarn";

/** In the order a folder with several JavaScript lock files is asked, when nothing in it says which counts. */
const JAVASCRIPT: readonly Manager[] = [pnpm, yarn, npm];
export const MANAGERS: readonly Manager[] = [composer, ...JAVASCRIPT];

const MAX_DEPTH = 6;
const FIND_TIMEOUT_MS = 2 * 60_000;
const ASK_TIMEOUT_MS = 60_000;

/** Folders nobody's own project is in: what a manager installed, and what starts with a dot. */
const PRUNED = ["node_modules", "vendor", "bower_components", ".?*"];

const anyOf = (names: readonly string[]): string[] => [
  "(",
  ...names.flatMap((name, index) => [...(index === 0 ? [] : ["-o"]), "-name", name]),
  ")",
];

const FIND = [
  "find",
  ".",
  "-maxdepth",
  String(MAX_DEPTH),
  ...anyOf(PRUNED),
  "-prune",
  "-o",
  "-type",
  "f",
  ...anyOf([...new Set(MANAGERS.flatMap(({ manifest, locks }) => [manifest, ...locks]))]),
  "-print0",
];

/** Says which of its arguments are programs the box has. */
const WHICH = 'for name; do command -v "$name" > /dev/null && echo "$name"; done; true';

const installedPackages = z.object({
  installed: z.array(z.object({ path: z.string().nullish().catch(undefined) })),
});

export interface FoundProject {
  folder: string;
  manager: Manager;
  lock: string;
  /** Whether the box has the manager at all. */
  available: boolean;
}

export interface FoundProjects {
  /** The shallowest first. */
  projects: FoundProject[];
  /** Folders whose name the panel can't hand back to a command, which are left alone. */
  unreadable: number;
}

const depthOf = (folder: string): number => (folder === "." ? 0 : folder.split("/").length);

const isInside = (folder: string, parent: string): boolean =>
  folder !== parent && (parent === "." || folder.startsWith(`${parent}/`));

/** The files of interest in each folder that has any. */
function byFolder(paths: readonly string[]): Map<string, Set<string>> {
  const folders = new Map<string, Set<string>>();
  for (const path of paths) {
    const relative = path.replace(/^\.\//, "");
    const at = relative.lastIndexOf("/");
    const folder = at === -1 ? "." : relative.slice(0, at);
    folders.set(folder, (folders.get(folder) ?? new Set()).add(relative.slice(at + 1)));
  }
  return folders;
}

/**
 * The projects of a workspace: the folders with a manager's manifest and lock file in them, whoever's
 * language that is. What Composer itself put there is not one, even where a framework has it installed
 * next to the site's own code, with the lock files its authors work with.
 */
export async function findProjects(
  deps: AppDeps,
  target: ServiceTarget,
  signal: AbortSignal,
): Promise<FoundProjects> {
  const found = await runInWorkspace(deps, target, { command: FIND }, { signal, timeoutMs: FIND_TIMEOUT_MS });
  const paths = found.stdout.toString("utf8").split("\0").filter(Boolean);
  // It also ends with an error when a single folder could not be opened, which says nothing of the others.
  if (found.exitCode !== 0 && paths.length === 0) {
    throw new Error(`The workspace could not be read: ${reasonOf(found.tail) ?? "no reason given"}`);
  }
  const folders = byFolder(paths);

  const programs = MANAGERS.map(({ program }) => program);
  const which = await runInWorkspace(
    deps,
    target,
    { command: ["sh", "-c", WHICH, "sh", ...programs] },
    { signal, timeoutMs: ASK_TIMEOUT_MS },
  );
  const present = new Set(which.stdout.toString("utf8").split("\n"));
  const isAvailable = ({ program }: Manager) => present.has(program);

  const lockOf = (manager: Manager, files: ReadonlySet<string>): string | undefined =>
    files.has(manager.manifest) ? manager.locks.find((lock) => files.has(lock)) : undefined;

  /** Of several JavaScript lock files, the one that counts. The others are leftovers of another manager. */
  const javascriptOf = async (folder: string, files: ReadonlySet<string>): Promise<Manager | undefined> => {
    const candidates = JAVASCRIPT.filter((manager) => lockOf(manager, files) !== undefined);
    if (candidates.length < 2) {
      return candidates[0];
    }
    const manifest = await runInWorkspace(
      deps,
      target,
      { command: ["cat", PACKAGE_JSON], folder },
      { signal, timeoutMs: ASK_TIMEOUT_MS },
    );
    const named = namedManager(manifest.stdout.toString("utf8"));
    return candidates.find(({ id }) => id === named) ?? candidates.find(isAvailable) ?? candidates[0];
  };

  /** Where Composer put each package of a project, relative to the workspace. */
  const installedBy = async (folder: string): Promise<string[]> => {
    const run = await runInWorkspace(
      deps,
      target,
      { command: ["composer", "show", "--path", "--format=json", "--no-interaction", "--no-ansi"], folder },
      { signal, timeoutMs: ASK_TIMEOUT_MS },
    );
    const list = installedPackages.safeParse(jsonIn(run.stdout.toString("utf8")));
    return (list.success ? list.data.installed : []).flatMap(({ path }) =>
      path?.startsWith(`${BOX_WORKSPACE_PATH}/`) === true
        ? [path.slice(BOX_WORKSPACE_PATH.length + 1).replace(/\/+$/, "")]
        : [],
    );
  };

  const readable = [...folders.keys()].filter((folder) => workspaceFolder.safeParse(folder).success);
  const candidates = readable.filter((folder) =>
    MANAGERS.some((manager) => lockOf(manager, folders.get(folder) ?? new Set()) !== undefined),
  );
  const installed: string[] = [];
  if (isAvailable(composer)) {
    for (const folder of candidates) {
      const hasComposer = lockOf(composer, folders.get(folder) ?? new Set()) !== undefined;
      if (hasComposer && candidates.some((other) => isInside(other, folder))) {
        installed.push(...(await installedBy(folder)));
      }
    }
  }

  const projects: FoundProject[] = [];
  const own = candidates
    .filter((folder) => !installed.some((path) => folder === path || isInside(folder, path)))
    .sort((a, b) => depthOf(a) - depthOf(b) || a.localeCompare(b));
  for (const folder of own) {
    const files = folders.get(folder) ?? new Set<string>();
    const javascript = await javascriptOf(folder, files);
    for (const manager of [composer, ...(javascript === undefined ? [] : [javascript])]) {
      const lock = lockOf(manager, files);
      if (lock !== undefined) {
        projects.push({ folder, manager, lock, available: isAvailable(manager) });
      }
    }
  }
  return { projects, unreadable: folders.size - readable.length };
}

export const isManaged = (project: FoundProject, folder: string, manager: DependencyManager): boolean =>
  project.folder === folder && project.manager.id === manager;
