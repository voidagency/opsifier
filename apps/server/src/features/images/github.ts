import type { ImageProblem } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import {
  createHook,
  deleteHook,
  fetchAccount,
  type GithubAccount,
  GithubError,
  updateHook,
} from "../github/client";
import { getGithubToken } from "../github/service";

/** What the panel asks of GitHub for its images. */
export interface GithubHost {
  /** Fails when GitHub doesn't take the token. */
  signIn(token: string): Promise<GithubAccount>;
  createHook: typeof createHook;
  updateHook: typeof updateHook;
  deleteHook: typeof deleteHook;
}

const real: GithubHost = { signIn: fetchAccount, createHook, updateHook, deleteHook };
const simulated = new WeakMap<AppDeps, GithubHost>();

/** Has this answer in place of GitHub, for a panel without Docker and for tests. */
export function simulateGithub(deps: AppDeps, host: GithubHost): void {
  simulated.set(deps, host);
}

export const githubOf = (deps: AppDeps): GithubHost => simulated.get(deps) ?? real;

/**
 * What is wrong with the account the panel reads GitHub with. Null when GitHub takes it: a repository it
 * can't read is then that repository's own matter.
 */
export async function githubProblem(deps: AppDeps): Promise<ImageProblem | null> {
  const token = getGithubToken(deps);
  if (token === null) {
    return {
      code: "github_missing",
      message: "The panel has no GitHub account to read this with. An administrator can connect one.",
    };
  }
  try {
    await githubOf(deps).signIn(token);
    return null;
  } catch (error) {
    if (!(error instanceof GithubError)) {
      throw error;
    }
    if (error.status === 401) {
      const reason = error.message;
      return {
        code: "github_refused",
        message: `GitHub no longer accepts the panel's account (${reason}). An administrator can connect it again in the settings.`,
        params: { reason },
      };
    }
    return error.status === 0 || error.status >= 500
      ? {
          code: "repository_host_unreachable",
          message: "github.com does not answer.",
          params: { host: "github.com" },
        }
      : null;
  }
}
