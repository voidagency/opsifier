import {
  type BoxRepositoryAccess,
  type BoxRepositoryStatus,
  type cloneBoxRepositoryRequest,
  type commitBoxRepositoryRequest,
  isBranchName,
  isSshRemote,
  MAX_REPOSITORY_BRANCHES,
  type pushBoxRepositoryRequest,
  type RepositoryDiff,
  type switchBoxBranchRequest,
} from "@opsifier/contract";
import type { z } from "zod";
import type { ActionContext, ActionRow, ActionRun } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { conflict } from "../../../core/errors";
import { holdToRequester, requireHostAccessNow } from "../../access/guard";
import type { Access } from "../../access/rules";
import { requireRunningBox } from "../../box/availability";
import { requireBox } from "../../box/service";
import type { StoredRepository } from "../../box/spec";
import type { ServiceTarget } from "../../services/service";
import { GitSourceError } from "../source/build/git";
import { repositoryKey } from "../source/identity";
import { cloneRepository } from "./clone";
import { commitFiles, switchBranch } from "./commit";
import type { Exchange } from "./exchange";
import { pullLatest } from "./pull";
import { pushBranch } from "./push";
import { remoteOf, withRemote } from "./remote";
import { requireLink } from "./settings";
import { readFileDiff, readRepositoryStatus } from "./working-copy";
import { GitRefusal, type WorkspaceGit, workspaceGit } from "./workspace-git";

export const CLONE_ACTION_TYPE = "box.repository-clone";
export const PULL_ACTION_TYPE = "box.repository-pull";
export const SWITCH_ACTION_TYPE = "box.repository-switch";
export const COMMIT_ACTION_TYPE = "box.repository-commit";
export const PUSH_ACTION_TYPE = "box.repository-push";

/** An HTTPS address can be read without a token when the repository is public. SSH always takes a key. */
function assertReachable({ url, sshKey }: StoredRepository): void {
  if (isSshRemote(url) && sshKey === null) {
    throw conflict(
      "repository_key_missing",
      "Generate an SSH key for this box first, and add it to the repository.",
    );
  }
}

/** Reaches the repository with what the box was given, from the panel. The box has no part in it. */
export async function testAccess(deps: AppDeps, target: ServiceTarget): Promise<BoxRepositoryAccess> {
  const repository = requireLink(deps, target);
  assertReachable(repository);
  try {
    return await withRemote(deps, remoteOf(deps, repository), {}, async (remote) => {
      const { defaultBranch, branches } = await remote.heads();
      const refusal = await remote.refusesWriting();
      return {
        read: true,
        write: refusal === null,
        detail: refusal ?? "",
        defaultBranch,
        branches: [...branches.keys()].filter(isBranchName).slice(0, MAX_REPOSITORY_BRANCHES),
      };
    });
  } catch (error) {
    if (error instanceof GitSourceError) {
      return { read: false, write: null, detail: error.message, defaultBranch: null, branches: [] };
    }
    throw error;
  }
}

/** Git in the folder of the box's repository, for a question asked of the running box right now. */
async function askBox(
  deps: AppDeps,
  target: ServiceTarget,
  access: Access,
): Promise<{ git: WorkspaceGit; repository: StoredRepository | null }> {
  const record = requireBox(deps, target);
  await requireHostAccessNow(deps, access, target, record);
  await requireRunningBox(deps, target, record);
  const { repository } = record.spec.box;
  return { git: workspaceGit(deps, target, repository?.folder ?? "."), repository };
}

/** Answered for a box linked to nothing as well: somebody may have made a repository in the console. */
export async function readStatus(
  deps: AppDeps,
  target: ServiceTarget,
  access: Access,
): Promise<BoxRepositoryStatus> {
  const { git, repository } = await askBox(deps, target, access);
  try {
    return await readRepositoryStatus(git, repository === null ? null : repositoryKey(repository.url));
  } catch (error) {
    // Git answered the first question and not the next ones, as in a repository that is damaged.
    if (error instanceof GitRefusal) {
      return { folder: git.folder, workingCopy: null, problem: { code: "failed", detail: error.message } };
    }
    throw error;
  }
}

export async function readDiff(
  deps: AppDeps,
  target: ServiceTarget,
  path: string,
  access: Access,
): Promise<RepositoryDiff> {
  return readFileDiff((await askBox(deps, target, access)).git, path);
}

interface Asked {
  deps: AppDeps;
  target: ServiceTarget;
  access: Access;
  actorEmail: string | undefined;
}

/** Queues work on the box's copy of its repository, in the folder it is in when the work starts. */
async function enqueue(
  { deps, target, access, actorEmail }: Asked,
  { type, title, joins = false }: { type: string; title: string; joins?: boolean },
  work: (git: WorkspaceGit, ctx: ActionContext) => Promise<void>,
): Promise<ActionRow> {
  const record = requireBox(deps, target);
  await requireHostAccessNow(deps, access, target, record);
  await requireRunningBox(deps, target, record);
  const assertStillAllowed = holdToRequester(deps, access, target);
  const run: ActionRun = async (ctx) => {
    await assertStillAllowed();
    const folder = requireBox(deps, target).spec.box.repository?.folder ?? ".";
    await work(workspaceGit(deps, target, folder, ctx.signal), ctx);
  };
  return deps.actions.enqueue({
    type,
    title: `${title} ${target.projectName}/${target.serviceName}`,
    ...target,
    actorEmail,
    run,
    ...(joins ? { join: () => run } : {}),
  });
}

/** The same, with the repository at the other end: the one the box was linked to when this was asked. */
async function enqueueExchange(
  asked: Asked,
  options: { type: string; title: string; joins?: boolean },
  work: (exchange: Exchange) => Promise<void>,
): Promise<ActionRow> {
  const { deps, target } = asked;
  const then = requireLink(deps, target);
  assertReachable(then);
  return enqueue(asked, options, async (git, ctx) => {
    const repository = requireLink(deps, target);
    if (repositoryKey(repository.url) !== repositoryKey(then.url)) {
      throw new Error("This box was linked to another repository since this was asked. Nothing was done.");
    }
    const remote = remoteOf(deps, repository);
    await work({
      git,
      remote,
      reach: (use) => withRemote(deps, remote, { signal: ctx.signal, log: ctx.log }, use),
      log: ctx.log,
    });
  });
}

export const enqueueClone = (asked: Asked, request: z.output<typeof cloneBoxRepositoryRequest>) =>
  enqueueExchange(
    asked,
    { type: CLONE_ACTION_TYPE, title: "Clone the repository into" },
    async (exchange) => {
      await cloneRepository(exchange, request);
      const { hooks } = requireBox(asked.deps, asked.target).spec.box;
      if (hooks.start.trim() !== "") {
        exchange.log("Restart the box to run its start hook on these files.");
      }
    },
  );

export const enqueuePull = (asked: Asked) =>
  enqueueExchange(
    asked,
    { type: PULL_ACTION_TYPE, title: "Pull from the repository into", joins: true },
    pullLatest,
  );

export const enqueueSwitch = (asked: Asked, request: z.output<typeof switchBoxBranchRequest>) =>
  enqueue(
    asked,
    {
      type: SWITCH_ACTION_TYPE,
      title: request.create ? `Create the branch ${request.name} in` : `Switch to ${request.name} in`,
    },
    (git, ctx) => switchBranch(git, request, ctx.log),
  );

const counted = (count: number): string => `${count} ${count === 1 ? "file" : "files"}`;

export const enqueueCommit = (asked: Asked, request: z.output<typeof commitBoxRepositoryRequest>) =>
  enqueue(
    asked,
    { type: COMMIT_ACTION_TYPE, title: `Commit ${counted(request.paths.length)} in` },
    (git, ctx) => commitFiles(git, request, ctx.log),
  );

export const enqueuePush = (asked: Asked, request: z.output<typeof pushBoxRepositoryRequest>) =>
  enqueueExchange(
    asked,
    { type: PUSH_ACTION_TYPE, title: `Push commits to ${request.to} from` },
    (exchange) => pushBranch(exchange, request),
  );
