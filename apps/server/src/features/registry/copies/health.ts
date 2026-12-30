import type { AppDeps } from "../../../core/context";
import type { LinkHealth } from "../../../core/link/protocol";
import { listRegistries } from "../record";
import { copierOf } from "./copier";

/** A copy that lacks something this long after it last had everything needs somebody to look at it. */
const LATE_MS = 24 * 60 * 60_000;

/**
 * How the registries of this server that copy another are doing. The first time one is filled can take days:
 * that is not being late for as long as versions keep coming.
 */
export const listCopies = (deps: AppDeps): LinkHealth["registryCopies"] =>
  listRegistries(deps).flatMap(({ id, projectName, name, createdAt, spec }) => {
    const { copyOf } = spec.registry;
    if (id === null || copyOf === null || copyOf.serving !== null) {
      return [];
    }
    const copier = copierOf(deps);
    const { problem, currentAt, missing, stopped } = copier.progressOf(id);
    const since =
      currentAt === null ? Math.max(createdAt.getTime(), copier.movedAt(id)) : Date.parse(currentAt);
    const trouble =
      problem === "full"
        ? ("full" as const)
        : deps.now() - since >= LATE_MS
          ? ("late" as const)
          : stopped !== null
            ? ("unusual" as const)
            : null;
    return [
      {
        projectName,
        name,
        trouble,
        problem,
        count: trouble === "unusual" ? (stopped ?? 0) : (missing?.versions ?? 0),
        currentAt,
      },
    ];
  });
