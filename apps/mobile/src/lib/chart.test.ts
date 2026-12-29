import { describe, expect, it } from "vitest";
import { niceMax, pathOf, thin } from "./chart";

describe("a chart's line", () => {
  const box = { width: 100, height: 50, from: 0, to: 10, max: 100 };

  it("goes from the first time to the last, the highest at the top", () => {
    expect(
      pathOf(
        [
          { at: 0, value: 0 },
          { at: 5, value: 50 },
          { at: 10, value: 100 },
        ],
        box,
      ),
    ).toBe("M0.0 50.0L50.0 25.0L100.0 0.0");
  });

  it("stops where nothing was measured, and stays in its frame", () => {
    expect(
      pathOf(
        [
          { at: 0, value: 10 },
          { at: 2, value: null },
          { at: 4, value: 500 },
        ],
        box,
      ),
    ).toBe("M0.0 45.0M40.0 0.0");
    expect(pathOf([], box)).toBe("");
  });

  it("has a scale a person reads", () => {
    expect([0, 0.3, 1, 7, 12, 180, 2_300].map(niceMax)).toEqual([1, 0.5, 1, 10, 20, 200, 5_000]);
    expect(niceMax(Number.NaN)).toBe(1);
  });

  it("keeps each peak when there are more points than pixels", () => {
    const points = Array.from({ length: 1_000 }, (_, at) => ({ at, value: at === 777 ? 99 : 1 }));
    const fewer = thin(points, 100);
    expect(fewer).toHaveLength(100);
    expect(fewer.some((point) => point.value === 99)).toBe(true);
    expect(thin(points.slice(0, 5), 100)).toHaveLength(5);
  });
});
