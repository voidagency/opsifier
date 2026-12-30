import type { ImageProblem, ImageSource, ImageTrouble } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { deleteTrouble, findTrouble, listImages, saveTrouble, type TroubleRow, updateImageRow } from "./repo";
import { sourceKey } from "./source";

/**
 * What keeps several images from being built at once: the host of their code, a registry they go to, the
 * server that builds them. It is kept in one place, told once, and the builds that need it wait.
 */

export type TroubleKind = ImageTrouble["kind"];

export const troubleId = (kind: TroubleKind, subject: string): string => `${kind}:${subject}`;

/**
 * What a registry that limits how much it is asked for is kept under: it limits one server, and answers the
 * others. Neither a registry's address nor the id of one of the panel's has an `@`.
 */
export const limitSubject = (address: string, builderId: string): string => `${address}@${builderId}`;

export function limitIn(subject: string): { address: string; builderId: string } | null {
  const at = subject.indexOf("@");
  return at === -1 ? null : { address: subject.slice(0, at), builderId: subject.slice(at + 1) };
}

/** Where the code of an image is, such as `github.com`. */
export const hostOf = (source: ImageSource): string => sourceKey(source).split("/")[0] ?? "";

/** What closes every repository of a host, or all those its account is needed for. */
const OF_THE_HOST: ReadonlySet<string> = new Set([
  "github_missing",
  "github_refused",
  "repository_host_unreachable",
]);
export const isOfTheHost = (problem: ImageProblem | null): problem is ImageProblem =>
  problem !== null && OF_THE_HOST.has(problem.code);

/** A registry that answers, and has been asked for too much. Asking it whether that is over is asking more. */
export const isLimit = (problem: ImageProblem): boolean => problem.code === "registry_limited";

/** Keeps what was found to be wrong. Found again by another image, it is still the same trouble. */
export function noteTrouble(
  deps: Pick<AppDeps, "db" | "now">,
  kind: TroubleKind,
  subject: string,
  problem: ImageProblem,
): void {
  const known = findTrouble(deps.db, kind, subject);
  const now = new Date(deps.now());
  saveTrouble(deps.db, {
    kind,
    subject,
    problem,
    since: known?.since ?? now,
    looks: known?.looks ?? 0,
    // Each build a registry turns away puts the end of its limit off.
    lookedAt: known === undefined || isLimit(problem) ? now : known.lookedAt,
  });
}

/** One more look that found it as wrong as before, unless it was over by some other way meanwhile. */
export function noteLook(
  deps: Pick<AppDeps, "db" | "now">,
  { kind, subject }: Pick<TroubleRow, "kind" | "subject">,
  problem: ImageProblem,
): void {
  const known = findTrouble(deps.db, kind, subject);
  if (known !== undefined) {
    saveTrouble(deps.db, { ...known, problem, looks: known.looks + 1, lookedAt: new Date(deps.now()) });
  }
}

/** It works again. The images it kept from being read are read again in their turn. */
export function endTrouble(deps: Pick<AppDeps, "db">, kind: TroubleKind, subject: string): void {
  deleteTrouble(deps.db, kind, subject);
  if (kind !== "host") {
    return;
  }
  for (const { id, source, repositoryProblem } of listImages(deps.db)) {
    if (isOfTheHost(repositoryProblem) && hostOf(source) === subject) {
      updateImageRow(deps.db, id, { repositoryProblem: null });
    }
  }
}
