import type { ImageBuild, ImageBuildName, ImageBuildStatus, ImageEntry } from "@opsifier/contract";
import type { VisualState } from "../../ui";

/** A finished success wears the running state's lamp, as an Action does. */
export const buildStates: Record<ImageBuildStatus, VisualState> = {
  waiting: "progress",
  running: "progress",
  succeeded: "running",
  failed: "failed",
  cancelled: "stopped",
};

export type ImageWords =
  | "building"
  | "serverGone"
  | "waiting"
  | "built"
  | "failed"
  | "cancelled"
  | "unread"
  | "never";

const imageStates: Record<ImageWords, VisualState> = {
  building: "progress",
  serverGone: "degraded",
  waiting: "progress",
  built: "running",
  failed: "failed",
  cancelled: "stopped",
  unread: "degraded",
  never: "stopped",
};

function wordsOf({ lastBuild, lostServer, waiting, troubles, repositoryProblem }: ImageEntry): ImageWords {
  if (lastBuild?.status === "running") {
    return "building";
  }
  // Nothing of it is built until somebody chooses another server.
  if (lostServer !== null) {
    return "serverGone";
  }
  // What holds many images is said once, for all of them: each keeps the state it had.
  if (troubles.length === 0 && waiting > 0) {
    return "waiting";
  }
  if (lastBuild?.status === "failed") {
    return "failed";
  }
  if (troubles.length === 0 && repositoryProblem !== null) {
    return "unread";
  }
  if (lastBuild === null) {
    return "never";
  }
  return lastBuild.status === "cancelled" ? "cancelled" : "built";
}

/** How an image is doing, and the word for it. */
export function stateOfImage(image: ImageEntry): { state: VisualState; words: ImageWords } {
  const words = wordsOf(image);
  return { state: imageStates[words], words };
}

export type NameFate = "waiting" | "done" | "kept" | "refused" | "failed" | "notGiven";

/** What there is to know of a name: the worst of what became of it, in all the registries together. */
export function fateOf({ outcomes }: ImageBuildName, { status }: Pick<ImageBuild, "status">): NameFate {
  const found = new Set(Object.values(outcomes));
  const worst = (["failed", "refused", "pending", "kept", "done"] as const).find((one) => found.has(one));
  if (worst !== undefined && worst !== "pending") {
    return worst;
  }
  return status === "waiting" || status === "running" ? "waiting" : "notGiven";
}

/** Whether a build gave a version, which is given once: the server then refuses to do it again. */
export const gaveVersion = ({ status, ref, names }: ImageBuild): boolean =>
  status === "succeeded" &&
  ref.kind !== "branch" &&
  names.some(({ moves, outcomes }) => !moves && Object.values(outcomes).includes("done"));
