import type { ImageProblem, ImageSource } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { AppError } from "../../core/errors";
import type { GitRemote } from "../service-tabs/source/build/git";
import { githubProblem } from "./github";
import { failure, problemOf } from "./problems";
import { findImageById, findTrouble, type ImageRow, updateImageRow } from "./repo";
import { openRepository, sourceKey } from "./source";
import { hostOf, noteTrouble } from "./troubles";

/** What was just found of a host holds this long. With its account refused, every repository fails in turn. */
const HOLDS_MS = 60_000;

/** What closes a whole host to the panel, when that is why one of its repositories can't be read. */
async function hostProblem(
  deps: AppDeps,
  source: ImageSource,
  error: AppError,
): Promise<ImageProblem | null> {
  const host = hostOf(source);
  if (error.code === "repository_host_unreachable") {
    return {
      code: "repository_host_unreachable",
      message: `${host} does not answer.`,
      params: { host, ...error.params },
    };
  }
  if (error.code !== "repository_access" || source.type !== "github") {
    return null;
  }
  const known = findTrouble(deps.db, "host", host);
  return known !== undefined && deps.now() - known.lookedAt.getTime() < HOLDS_MS
    ? known.problem
    : githubProblem(deps);
}

/** The words for why a repository could not be read: those of its host when they are the reason. */
export async function explained(
  deps: AppDeps,
  source: ImageSource,
  error: unknown,
): Promise<{ error: unknown; shared: ImageProblem | null }> {
  const shared = error instanceof AppError ? await hostProblem(deps, source, error) : null;
  return shared === null
    ? { error, shared }
    : { error: failure(shared.code, shared.message, shared.params), shared };
}

/** Keeps what came of a reading with each image it was for, unless its repository is another one by now. */
export function noteReading(
  deps: Pick<AppDeps, "db">,
  images: readonly ImageRow[],
  repositoryProblem: ImageProblem | null,
): void {
  for (const { id, source } of images) {
    const now = findImageById(deps.db, id);
    if (
      now !== undefined &&
      sourceKey(now.source) === sourceKey(source) &&
      JSON.stringify(now.repositoryProblem ?? null) !== JSON.stringify(repositoryProblem)
    ) {
      updateImageRow(deps.db, id, { repositoryProblem });
    }
  }
}

/**
 * Reads the repository some images share, and keeps with them what was in the way, unless this is for something
 * that is to leave no trace.
 */
export async function readFor<T>(
  deps: AppDeps,
  images: readonly [ImageRow, ...ImageRow[]],
  read: (remote: GitRemote) => Promise<T>,
  { kept = true }: { kept?: boolean } = {},
): Promise<T> {
  const [{ source }] = images;
  const note = (problem: ImageProblem | null): void => {
    if (kept) {
      noteReading(deps, images, problem);
    }
  };
  try {
    const answer = await read(openRepository(deps, images[0]));
    note(null);
    return answer;
  } catch (cause) {
    if (!(cause instanceof AppError)) {
      throw cause;
    }
    if (cause.code === "ref_missing") {
      // It was read, and has no such branch or tag.
      note(null);
      throw cause;
    }
    const { error, shared } = await explained(deps, source, cause);
    if (kept && shared !== null) {
      noteTrouble(deps, "host", hostOf(source), shared);
    }
    note(shared ?? problemOf(cause));
    throw error;
  }
}
