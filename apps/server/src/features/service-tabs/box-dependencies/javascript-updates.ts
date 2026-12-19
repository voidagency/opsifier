import type { DependencyManager } from "@opsifier/contract";
import { type Attempt, attemptOf, INSTALLING_FIRST, type Manager, unsettledBy } from "./manager";
import { PACKAGE_JSON, readPackageJson } from "./manifest";
import { adviceOn, nodeMismatch } from "./node-version";
import { brokenPatches, stoppedByPatches, unappliedIn } from "./patches";
import { allowVersions, PNPM_WORKSPACE, pinsOn } from "./pins";
import { allows } from "./ranges";
import { type ProjectShell, textOf } from "./shell";
import { clip } from "./text";
import { isNewer } from "./versions";
import { rewritten, textsInJson } from "./written";

/**
 * What npm, pnpm and Yarn have in common. Each has a command that updates one package, and each of those
 * can announce a version that the project's next install takes back, or leave out what the project does
 * after an install. So an update here always ends with that install, and is judged by what it left.
 */

const MAX_VERSION = 100;

/** Prints the version in each package's own folder: what is there, whatever a lock file says. */
const READ_VERSIONS = [
  "for (const name of process.argv.slice(1)) {",
  '  try { const file = require("fs").readFileSync("node_modules/" + name + "/package.json", "utf8");',
  '    console.log(name + " " + JSON.parse(file).version); } catch {}',
  "}",
].join("\n");

/** How each refuses a package made for another Node.js. Said in passing, the same is only a warning. */
const OTHER_NODE =
  /^error .*The engine "node" is incompatible|^npm (?:error|ERR!) code EBADENGINE|ERR_PNPM_UNSUPPORTED_ENGINE/;
const NEEDS_OTHER_NODE =
  "This needs another Node.js than this box has. It is chosen in the box's modules, and deploying the box again brings its newest build.";

export interface JavaScriptTool {
  id: Exclude<DependencyManager, "composer">;
  /** Installs the project from what its files ask for, and writes the lock file that goes with them. */
  install: readonly string[];
  /** Installs the project from its lock file, and leaves that as it is. */
  restore: readonly string[];
  /** Moves packages as far as their range allows. */
  upgrade(names: readonly string[]): string[];
  /** The lines that say why it failed, out of everything it printed. */
  reason(tail: readonly string[]): readonly string[];
  /** Whether it leaves the packages it had installed when it fails. */
  undoes: boolean;
  /** The versions its lock file has. */
  locked(shell: ProjectShell, names: readonly string[]): Promise<Map<string, string>>;
}

type Updates = Required<
  Pick<Manager, "otherFiles" | "prepare" | "update" | "versions" | "reinstall" | "explain">
>;

async function installedVersions(
  shell: ProjectShell,
  names: readonly string[],
): Promise<Map<string, string>> {
  if (names.length === 0) {
    return new Map();
  }
  const run = await shell.ask(["node", "-e", READ_VERSIONS, ...names]);
  return new Map(
    run.stdout
      .toString("utf8")
      .split("\n")
      .flatMap((line) => {
        const [name = "", version] = line.trim().split(" ");
        const read = clip(version, MAX_VERSION);
        return read === null ? [] : [[name, read] as const];
      }),
  );
}

export function updatesWith(tool: JavaScriptTool): Updates {
  const failure = (attempt: Attempt): Attempt => (tool.undoes ? attempt : unsettledBy(attempt));

  /** Its reason, after what it takes somebody who knows the manager to read in it. */
  const reasonWith =
    (aboutNode: string) =>
    (tail: readonly string[]): readonly string[] => [
      ...(tail.some((line) => OTHER_NODE.test(line)) ? [aboutNode] : []),
      ...unappliedIn(tail).map((file) => `${file} does not apply.`),
      ...tool.reason(tail),
    ];

  /** Runs an install, and says which of the project's own patches don't apply to what it left. */
  const installWith = async (
    shell: ProjectShell,
    command: readonly string[],
    aboutNode = NEEDS_OTHER_NODE,
  ): Promise<Attempt> => {
    const run = await shell.run([...command]);
    const attempt = attemptOf(run, reasonWith(aboutNode));
    return attempt.ok || stoppedByPatches(run.tail)
      ? { ok: true, reason: null, brokenPatches: await brokenPatches(shell, run.tail) }
      : failure(attempt);
  };

  const versions: Updates["versions"] = async (shell, names) => {
    const wanted = readPackageJson(await textOf(shell, PACKAGE_JSON));
    // One that others brought in can be there several times, and only the lock file has them all.
    const installed = await installedVersions(
      shell,
      names.filter((name) => wanted.has(name)),
    );
    return new Map([...(await tool.locked(shell, names)), ...installed]);
  };

  return {
    otherFiles: tool.id === "pnpm" ? [PNPM_WORKSPACE] : [],
    versions,

    async prepare(shell, log) {
      log(INSTALLING_FIRST);
      const mismatch = await nodeMismatch(shell);
      const advice = mismatch === null ? undefined : adviceOn(mismatch);
      if (advice !== undefined) {
        log(`  ${advice}`);
      }
      return installWith(shell, tool.restore, advice);
    },

    async update(shell, requests) {
      let last: Attempt = { ok: true, reason: null };
      const exact = requests.filter((p) => p.exact);
      if (exact.length) {
        if (exact.length !== requests.length)
          return { ok: false, reason: "Apply exact and floating requests separately." };
        const raw = await textOf(shell, PACKAGE_JSON);
        const fields = textsInJson(raw);
        const changes = [];
        for (const p of exact) {
          const entries = fields.filter(
            (e) =>
              e.path.length === 2 &&
              ["dependencies", "devDependencies", "optionalDependencies"].includes(e.path[0] ?? "") &&
              e.path[1] === p.name,
          );
          if (!entries.length || entries.some((e) => allows(e.value, p.wanted) !== true))
            return { ok: false, reason: `Check ${p.name} against the current manifest before updating.` };
          for (const text of entries) changes.push({ text, value: p.wanted });
        }
        // Keep the exact declaration so that the next frozen install agrees with the new lockfile.
        await shell.write(PACKAGE_JSON, Buffer.from(rewritten(raw, changes)));
        return installWith(shell, tool.install);
      }
      const widened = requests.filter(({ range }) => range !== null);
      if (widened.length > 0) {
        const refusal = await allowVersions(shell, tool.id, widened);
        if (refusal !== null) {
          return { ok: false, reason: refusal, said: refusal };
        }
        last = await installWith(shell, tool.install);
        if (!last.ok) {
          return last;
        }
        const now = await versions(
          shell,
          widened.map(({ name }) => name),
        );
        for (const { name, wanted } of widened) {
          const version = now.get(name);
          if (version !== undefined && version !== wanted && !isNewer(version, wanted)) {
            const pins = await pinsOn(shell, tool.id, name);
            const reason = [
              `The project's own install puts ${name} back at ${version}.`,
              ...(pins ?? []),
            ].join("\n");
            return { ok: false, reason, said: reason, unsettled: true };
          }
        }
      }
      const within = requests.filter(({ range }) => range === null);
      if (within.length > 0) {
        const names = within.map(({ name }) => name);
        const moved = attemptOf(await shell.run(tool.upgrade(names)), reasonWith(NEEDS_OTHER_NODE));
        if (!moved.ok) {
          return failure(moved);
        }
        // Once it has moved: a lock file that no longer goes with `package.json` is one Yarn refuses.
        await allowVersions(shell, tool.id, within);
        last = await installWith(shell, tool.install);
      }
      return last;
    },

    reinstall: (shell) => installWith(shell, tool.restore),

    explain: async (shell, name) => (await pinsOn(shell, tool.id, name))?.join("\n") ?? null,
  };
}
