import type { Readable, Writable } from "node:stream";
import { BOX_WORKSPACE_PATH } from "@opsifier/contract";
import type { AppDeps } from "../../../core/context";
import { runInWorkspace, type WorkspaceRun } from "../../box/workspace-run";
import type { ServiceTarget } from "../../services/service";
import { describeGitFailure } from "../source/build/git";

const READ_TIMEOUT_MS = 30_000;

/**
 * What holds whatever the repository's own settings say. Its hooks are there for whoever commits at a
 * keyboard: they may ask a question, or take what the box doesn't have, and nobody would be there to see
 * it. Signing asks for a key. And to Git the workspace can look like somebody else's folder: root owns one
 * that held files before its box first started.
 */
const SETTINGS: ReadonlyArray<readonly [string, string]> = [
  ["safe.directory", "*"],
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["core.quotePath", "false"],
  ["commit.gpgSign", "false"],
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
];

/** Who moves branches here, in the record Git keeps of it. A commit names the person who made it. */
export const PANEL_IDENTITY = { name: "Opsifier", email: "opsifier@localhost" } as const;

/** Through the environment rather than as options, so that a script's own calls to Git get it too. */
function environment(folder: string): string[] {
  const parent = folder.includes("/") ? `/${folder.slice(0, folder.lastIndexOf("/"))}` : "";
  return [
    "LC_ALL=C",
    "GIT_TERMINAL_PROMPT=0",
    "GIT_PAGER=cat",
    "GIT_EDITOR=true",
    "GIT_NO_LAZY_FETCH=1",
    // Looking at a repository never gets in the way of a command somebody runs in the console.
    "GIT_OPTIONAL_LOCKS=0",
    // The repository of this folder, never one above it.
    `GIT_CEILING_DIRECTORIES=${folder === "." ? "/" : `${BOX_WORKSPACE_PATH}${parent}`}`,
    `GIT_AUTHOR_NAME=${PANEL_IDENTITY.name}`,
    `GIT_AUTHOR_EMAIL=${PANEL_IDENTITY.email}`,
    `GIT_COMMITTER_NAME=${PANEL_IDENTITY.name}`,
    `GIT_COMMITTER_EMAIL=${PANEL_IDENTITY.email}`,
    `GIT_CONFIG_COUNT=${SETTINGS.length}`,
    ...SETTINGS.flatMap(([key, value], index) => [
      `GIT_CONFIG_KEY_${index}=${key}`,
      `GIT_CONFIG_VALUE_${index}=${value}`,
    ]),
  ];
}

export interface GitCall {
  stdin?: Readable | string | null;
  /** Receives what it answers as it comes. Never ended here. */
  stdout?: Writable;
  /** Added to what every command gets. */
  env?: string[];
  /** Stops this command, as a cancel of the Action does. Null for one that a cancel must not stop. */
  signal?: AbortSignal | null;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

const LOCKED = /Unable to create '(.+\.lock)': File exists/;

/** Why Git stopped, in its own words, except where its last lines are only advice. */
export function whatGitSaid({ exitCode, tail }: Pick<WorkspaceRun, "exitCode" | "tail">): string {
  const lock = LOCKED.exec(tail.join("\n"))?.[1];
  return lock === undefined
    ? describeGitFailure(tail) || `git exited with ${exitCode}`
    : `another Git command is at work in this repository. If there is none, one left ${lock} behind: remove it in the console.`;
}

/** Git said no. The message is its own; `said` is everything it wrote, for telling one refusal from another. */
export class GitRefusal extends Error {
  override readonly name = "GitRefusal";

  constructor(
    message: string,
    readonly said: readonly string[],
  ) {
    super(message);
  }
}

/** Git in one folder of a box's workspace, run by the box as its own user. */
export interface WorkspaceGit {
  /** Relative to the workspace, where `.` is the workspace itself. */
  readonly folder: string;
  /** Runs a command and gives back how it went, whatever that is. */
  run(args: readonly string[], call?: GitCall): Promise<WorkspaceRun>;
  /** Runs one that has to work, and gives back what it answered. Throws {@link GitRefusal} otherwise. */
  ask(args: readonly string[], call?: GitCall): Promise<string>;
  /** For the little that Git has no command for. The folder is `$1`, and `args` come after it. */
  script(text: string, args?: readonly string[], call?: GitCall): Promise<WorkspaceRun>;
  /** The same Git in another folder. */
  in(folder: string): WorkspaceGit;
}

export function workspaceGit(
  deps: Pick<AppDeps, "docker">,
  target: ServiceTarget,
  folder: string,
  signal?: AbortSignal,
): WorkspaceGit {
  const start = (
    command: string[],
    { stdin, stdout, env = [], signal: own, timeoutMs, maxOutputBytes }: GitCall,
  ) =>
    runInWorkspace(
      deps,
      target,
      { command, env: [...environment(folder), ...env], stdin },
      {
        signal:
          own === null
            ? undefined
            : own === undefined || signal === undefined
              ? (own ?? signal)
              : AbortSignal.any([signal, own]),
        timeoutMs: timeoutMs ?? READ_TIMEOUT_MS,
        stdout,
        maxOutputBytes,
      },
    );
  const run: WorkspaceGit["run"] = (args, call = {}) => start(["git", "-C", folder, ...args], call);
  return {
    folder,
    run,
    async ask(args, call) {
      const result = await run(args, call);
      if (result.exitCode !== 0) {
        throw new GitRefusal(whatGitSaid(result), result.tail);
      }
      return result.stdout.toString("utf8");
    },
    script: (text, args = [], call = {}) => start(["sh", "-c", text, "sh", folder, ...args], call),
    in: (other) => workspaceGit(deps, target, other, signal),
  };
}
