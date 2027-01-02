import type { ReadyOutcome, ReadyPoint } from "./ready-checks";
import type { TestDevice, TestEntry, TestPicture } from "./service-tabs/site-tests";

/** A point as it is read: once when both screens say the same of it, and once for each when they don't. */
export interface FoundPoint extends ReadyPoint {
  /** The one screen it is so on, when the other says something else. */
  only: TestDevice | null;
  pictures: Array<TestPicture & { device: TestDevice }>;
}

/** The points of a ready-made check, in the order they are read. */
export function foundPoints(tests: readonly TestEntry[]): FoundPoint[] {
  const screens = new Set(tests.map(({ project }) => project)).size;
  const points = new Map<string, { point: FoundPoint; seenOn: TestDevice[] }>();
  for (const { ready, project, pictures } of tests) {
    if (ready === null) {
      continue;
    }
    const device: TestDevice = project === "phone" ? "phone" : "desktop";
    const { code, page, outcome, reason, seen } = ready;
    const key = JSON.stringify([code, page, outcome, reason, [...seen].sort()]);
    const known = points.get(key) ?? { point: { ...ready, only: null, pictures: [] }, seenOn: [] };
    known.seenOn.push(device);
    known.point.pictures.push(...pictures.map((picture) => ({ ...picture, device })));
    points.set(key, known);
  }
  return [...points.values()].map(({ point, seenOn: [device = null, ...others] }) => ({
    ...point,
    only: screens > 1 && others.length === 0 ? device : null,
  }));
}

/** The worst of them first. What does not apply on one screen is as the other one says. */
const WORST: readonly ReadyOutcome[] = ["failed", "undone", "warned", "passed", "skipped"];

/** Each point once, as the screen it is worst on says it. */
export function worstPoints<Point extends Pick<ReadyPoint, "code" | "page" | "outcome">>(
  points: readonly Point[],
): Point[] {
  const worst = new Map<string, Point>();
  for (const point of points) {
    const key = JSON.stringify([point.code, point.page]);
    const known = worst.get(key);
    if (known === undefined || WORST.indexOf(point.outcome) < WORST.indexOf(known.outcome)) {
      worst.set(key, point);
    }
  }
  return [...worst.values()];
}

export interface ReadyTotals {
  /** How many points were looked at, whichever screen says what of them. */
  total: number;
  counts: Record<ReadyOutcome, number>;
}

/** How many points came to each outcome. One that is not the same on both screens counts for the worst of them. */
export function readyTotals(points: readonly Pick<FoundPoint, "code" | "page" | "outcome">[]): ReadyTotals {
  const worst = worstPoints(points);
  const counts: ReadyTotals["counts"] = { passed: 0, warned: 0, failed: 0, skipped: 0, undone: 0 };
  for (const { outcome } of worst) {
    counts[outcome] += 1;
  }
  return { total: worst.length, counts };
}
