import { z } from "zod";
import { PACKAGE_JSON } from "./manifest";
import { type ProjectShell, textOf } from "./shell";
import { jsonIn } from "./text";

/**
 * patch-package keeps the changes a project makes to its dependencies, as files that each suit one
 * version of one package. It skips a file that no longer suits its package, and the install around it
 * still ends well: only what it printed, or a run told to be strict, says that a change is gone.
 */

const TOOL = "patch-package";
const PROGRAM = `node_modules/.bin/${TOOL}`;
const DEFAULT_FOLDER = "patches";
const FOLDER = /\bpatch-package\b[^&|;]*?--patch-dir[=\s]+["']?([^\s"'&|;]+)/;

/** What its strict run ends with. Anything else is it not being there, or not being asked properly. */
const NOT_ALL_APPLIED = 1;

const FAILED = /\*\*ERROR\*\*|Failed to apply patch/;
const PATCH_FILE = /[^\s/\\"'`]+\.patch\b/g;
const NOT_THERE = /Patch file found for package \S+ which is not present at (?:\S*?)node_modules\/(\S+)/;

/** Its last line when some did not apply, once it has tried them all. */
const ENDED_ON_ERRORS = /\bpatch-package finished with\b.*\berror/;
/** What a manager adds of its own after the script that stopped it. */
const CLOSING = /^(?:npm |error |info |Error: |\s|\S+ \w+: Failed$)/;

const packageScripts = z.object({ scripts: z.record(z.string(), z.string()) });

/** Where a project's scripts say its patches are. */
export function patchFolderIn(manifest: string): string {
  const parsed = packageScripts.safeParse(jsonIn(manifest));
  const folders = parsed.success
    ? Object.values(parsed.data.scripts).flatMap((command) => FOLDER.exec(command)?.[1] ?? [])
    : [];
  return folders[0]?.replace(/^\.\/|\/+$/g, "") ?? DEFAULT_FOLDER;
}

/** The patches that are said not to apply, by their file. Of a package that is gone, only its name is. */
export function unappliedIn(lines: readonly string[]): string[] {
  const files = lines.some((line) => FAILED.test(line))
    ? lines.flatMap((line) => line.match(PATCH_FILE) ?? [])
    : [];
  const gone = lines.flatMap((line) => {
    const path = NOT_THERE.exec(line)?.[1];
    // As it names its files: `@acme/kit` is `@acme+kit`, and one that is inside of another comes after `++`.
    return path === undefined
      ? []
      : [`${path.replaceAll("/node_modules/", "++").replaceAll("/", "+")}+*.patch`];
  });
  return [...new Set([...files, ...gone])].sort();
}

/**
 * Whether an install failed over its patches and nothing else: they were its last step, so all of its
 * packages are in place. Anything a script said after them may be what failed.
 */
export function stoppedByPatches(lines: readonly string[]): boolean {
  const said = lines.filter((line) => line.trim() !== "");
  const last = said.findLastIndex((line) => ENDED_ON_ERRORS.test(line));
  return last !== -1 && said.slice(last + 1).every((line) => CLOSING.test(line));
}

/** The patches of a project that don't apply to what an install, which printed this, left there. */
export async function brokenPatches(shell: ProjectShell, printed: readonly string[]): Promise<string[]> {
  const manifest = await textOf(shell, PACKAGE_JSON);
  const folder = patchFolderIn(manifest);
  const inFolder = (files: readonly string[]) => files.map((file) => `${folder}/${file}`);

  const named = unappliedIn(printed);
  if (named.length > 0 || !manifest.includes(TOOL)) {
    return inFolder(named);
  }
  // The install may not run it at all. Asked twice, it finds each patch already there.
  const elsewhere = folder === DEFAULT_FOLDER ? [] : ["--patch-dir", folder];
  const run = await shell.listen([PROGRAM, "--error-on-fail", ...elsewhere]);
  if (run.exitCode !== NOT_ALL_APPLIED) {
    return [];
  }
  const found = unappliedIn(run.tail);
  return found.length > 0 ? inFolder(found) : [`${folder}/`];
}
