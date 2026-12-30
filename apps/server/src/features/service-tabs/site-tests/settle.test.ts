import { describe, expect, it } from "vitest";

const { untilSettled } = await import(new URL("./runner/settle.mjs", import.meta.url).href);

/** How many seconds a site is waited for, when each second it gives the next of these answers, then the last one. */
async function waited(answers: readonly (number | null)[], patienceS = 180, options = {}) {
  let second = 0;
  let announced = 0;
  await untilSettled(async () => answers[Math.min(second, answers.length - 1)], patienceS * 1_000, {
    now: () => second * 1_000,
    pause: async (ms: number) => {
      second += ms / 1_000;
    },
    onWait: () => {
      announced += 1;
    },
    ...options,
  });
  return { seconds: second, announced };
}
const times = (count: number, status: number | null) => Array.from({ length: count }, () => status);

describe("waiting for a site that was just deployed", () => {
  it("does not wait for one that answers, whatever it says of itself", async () => {
    for (const status of [200, 301, 401, 403, 500]) {
      expect(await waited([status])).toEqual({ seconds: 0, announced: 0 });
    }
  });

  it("leaves one that is still starting all the time it was given", async () => {
    for (const status of [null, 502, 503, 504]) {
      expect(await waited([...times(120, status), 200])).toEqual({ seconds: 120, announced: 1 });
      expect(await waited([status])).toEqual({ seconds: 180, announced: 1 });
    }
  });

  it("does not leave a site without its page for minutes", async () => {
    expect(await waited([404])).toEqual({ seconds: 15, announced: 1 });
    expect(await waited([404], 0)).toEqual({ seconds: 0, announced: 0 });
  });

  it("takes a program that has nothing there for one that is ready, when that is all it is asked", async () => {
    expect(await waited([404], 180, { missingMs: 0 })).toEqual({ seconds: 0, announced: 0 });
    expect(await waited([...times(20, 502), 404], 180, { missingMs: 0 })).toEqual({
      seconds: 20,
      announced: 1,
    });
  });

  it("gives a server that listens before its site is in place the time to put it there", async () => {
    expect(await waited([...times(60, 502), ...times(10, 404), 200])).toEqual({ seconds: 70, announced: 1 });
    expect(await waited([...times(10, 404), ...times(10, 502), ...times(10, 404), 200])).toEqual({
      seconds: 30,
      announced: 1,
    });
  });
});
