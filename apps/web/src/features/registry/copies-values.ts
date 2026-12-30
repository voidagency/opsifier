import type { RegistryCopies, RegistryCopy, RegistryCopyState } from "@opsifier/contract";
import type { VisualState } from "../../ui";

/** What to call a registry on a page of a project: with its project only when that is another one. */
export const nameIn = (project: string, place: { project: string; service: string }): string =>
  place.project === project ? place.service : `${place.project}/${place.service}`;

export const lampOf: Record<RegistryCopyState, VisualState> = {
  waiting: "progress",
  copying: "progress",
  current: "running",
  late: "degraded",
};

const worstFirst = ["late", "waiting", "copying", "current"] as const satisfies readonly RegistryCopyState[];

/** How several copies are doing, which is as badly as the worst of them. Null when there is none. */
export const worstOf = (copies: readonly RegistryCopy[]): RegistryCopyState | null =>
  worstFirst.find((state) => copies.some((copy) => copy.state === state)) ?? null;

/**
 * What keeps a copy from taking the place of its original for now. Nothing does while the original doesn't
 * answer, not even a switch under way: that one may be waiting for a server that is lost for good.
 */
export function switchObstacle(
  { original, switching }: Pick<RegistryCopies, "original" | "switching">,
  { problem, currentAt }: RegistryCopy,
): "running" | "silent" | "outdated" | "behind" | null {
  const alive = original.state === "answering";
  if (alive && switching !== null) {
    return "running";
  }
  if (problem === "silent" || problem === "outdated") {
    return problem;
  }
  return alive && currentAt === null ? "behind" : null;
}

/** A name for the next copy that no other copy has. */
export function nameForCopy(service: string, copies: readonly RegistryCopy[]): string {
  const taken = new Set(copies.map((copy) => copy.service));
  const first = `${service}-copy`;
  let name = first;
  for (let number = 2; taken.has(name); number += 1) {
    name = `${first}-${number}`;
  }
  return name;
}
