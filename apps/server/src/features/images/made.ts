import type { AppDeps } from "../../core/context";
import { badRequest, conflict } from "../../core/errors";
import type { LinkMade } from "../../core/link/protocol";
import { type BuildRow, findBuild, findImage, listTagsOf } from "./repo";

const FAILED = new Set<BuildRow["status"]>(["failed", "cancelled"]);

/**
 * What one build of a project made, for whoever deploys it by its number: exactly which image, and the names
 * that lead to it now in each registry. A name that was given to another image since is none of them.
 */
export function madeBy(
  deps: Pick<AppDeps, "db">,
  projectName: string,
  { image: imageName, build: number }: { image: string; build: number },
): LinkMade {
  const missing = (field: "image" | "build", message: string) =>
    badRequest("validation_failed", "Some fields need attention.", { [field]: message });
  const image = findImage(deps.db, projectName, imageName);
  if (image === undefined) {
    throw missing("image", `This project has no image called ${imageName}`);
  }
  const build = findBuild(deps.db, image.id, number);
  if (build === undefined) {
    throw missing("build", `The image ${imageName} has no build ${number}`);
  }
  const { digest, status, commit } = build;
  const params = { image: imageName, build: number };
  if (status !== "succeeded" || digest === null) {
    throw conflict(
      "build_not_done",
      FAILED.has(status)
        ? `Build ${number} of ${imageName} did not succeed: there is nothing of it to deploy.`
        : `Build ${number} of ${imageName} is not done yet.`,
      undefined,
      params,
    );
  }
  // Its own names first, then those it was given since; and of each, one that will never lead elsewhere.
  const own = new Map(build.names.map((name) => [name.name, name.outcomes]));
  const leading = listTagsOf(deps.db, image.id, digest).sort(
    (one, other) =>
      Number(own.has(other.name)) - Number(own.has(one.name)) || Number(one.moves) - Number(other.moves),
  );
  const names = build.repositories.flatMap((repository) =>
    leading
      .filter(({ name }) => (own.get(name)?.[repository] ?? "done") === "done")
      .map(({ name }) => ({ repository, tag: name })),
  );
  if (names.length === 0) {
    throw conflict(
      "image_changed",
      `No name leads to what build ${number} of ${imageName} made any more: they were given to another image since.`,
      undefined,
      params,
    );
  }
  return { image: imageName, build: number, commit, digest, names };
}
