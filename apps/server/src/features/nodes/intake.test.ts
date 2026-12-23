import { describe, expect, it } from "vitest";
import { LineCutter, Pace } from "./intake";

describe("cutting what a node says into lines", () => {
  it("puts together what came in pieces", () => {
    const cutter = new LineCutter(10);
    expect(["one", "\ntwo\nth", "ree", "\n", "\nfour"].flatMap((piece) => cutter.cut(piece))).toEqual([
      "one",
      "two",
      "three",
      "",
    ]);
    expect(cutter.cut("\n")).toEqual(["four"]);
  });

  it("drops a line that is too long, in one piece or in many, and no other", () => {
    const cutter = new LineCutter(5);
    expect(cutter.cut("fits\ntoo long\nfine\n")).toEqual(["fits", "fine"]);
    expect(["abc", "def", "ghi", "jkl"].flatMap((piece) => cutter.cut(piece))).toEqual([]);
    expect(cutter.cut("mno\nnext\n")).toEqual(["next"]);
  });
});

describe("the pace of what is read", () => {
  const signal = new AbortController().signal;
  const time = async (work: () => Promise<unknown>) => {
    const startedAt = performance.now();
    await work();
    return performance.now() - startedAt;
  };

  it("lets so many through at once, then so many a second", async () => {
    const pace = new Pace(5, 100);
    const read = async (count: number) => {
      for (let index = 0; index < count; index += 1) {
        await pace.next(signal);
      }
    };
    expect(await time(() => read(5))).toBeLessThan(10);
    expect(await time(() => read(10))).toBeGreaterThan(80);
  });

  it("makes up for the time nothing came, and no more than that", async () => {
    const pace = new Pace(3, 100);
    for (let index = 0; index < 3; index += 1) {
      await pace.next(signal);
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
    const startedAt = performance.now();
    for (let index = 0; index < 6; index += 1) {
      await pace.next(signal);
    }
    expect(performance.now() - startedAt).toBeGreaterThan(20);
  });

  it("ends with whoever was reading", async () => {
    const pace = new Pace(1, 0.1);
    const reading = new AbortController();
    await pace.next(reading.signal);
    const next = pace.next(reading.signal);
    reading.abort();
    await expect(next).rejects.toThrow();
    await expect(pace.next(reading.signal)).rejects.toThrow();
  });
});
