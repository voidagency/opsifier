import { describe, expect, it } from "vitest";
import { allTogether } from "./context";

const context = () => {
  const lines: string[] = [];
  return {
    lines,
    ctx: { log: (line: string) => void lines.push(line), signal: new AbortController().signal },
  };
};
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("doing several things at the same time", () => {
  it("tells them one after the other, whichever ends first", async () => {
    const { lines, ctx } = context();
    let atOnce = 0;
    let most = 0;
    await allTogether([30, 1, 15], ctx, async (ms, own) => {
      atOnce += 1;
      most = Math.max(most, atOnce);
      own.log(`${ms} begins`);
      await later(ms);
      own.log(`${ms} ends`);
      atOnce -= 1;
    });
    expect(most).toBe(3);
    expect(lines).toEqual(["30 begins", "30 ends", "1 begins", "1 ends", "15 begins", "15 ends"]);
  });

  it("stops the others when one fails, and says why that one did", async () => {
    const { lines, ctx } = context();
    const work = allTogether(["slow", "broken"], ctx, async (name, own) => {
      own.log(`${name} begins`);
      if (name === "broken") {
        throw new Error("It does not start.");
      }
      await new Promise((_resolve, reject) =>
        own.signal.addEventListener("abort", () => reject(new Error("It was stopped."))),
      );
    });
    await expect(work).rejects.toThrow("It does not start.");
    expect(lines).toEqual(["slow begins", "broken begins"]);
  });

  it("is over at once when there is nothing to do", async () => {
    const { ctx } = context();
    await expect(allTogether([], ctx, async () => {})).resolves.toBeUndefined();
  });
});
