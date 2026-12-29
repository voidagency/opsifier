import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LeftScreen, whenAgentReady } from "./agent-ready";

const starting = Object.assign(new Error("starting"), { code: "studio_agent_starting" });

describe("a message while the agent wakes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is sent again until the agent takes it, and says that it waits", async () => {
    const request = vi
      .fn()
      .mockRejectedValueOnce(starting)
      .mockRejectedValueOnce(starting)
      .mockResolvedValue(7);
    const waiting: boolean[] = [];
    const sent = whenAgentReady(request, { onWaiting: (now) => waiting.push(now), alive: () => true });
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(sent).resolves.toBe(7);
    expect(request).toHaveBeenCalledTimes(3);
    expect(waiting).toEqual([true, true, false]);
  });

  it("gives up after three minutes, at once on another refusal, and when the screen is left", async () => {
    const never = expect(whenAgentReady(() => Promise.reject(starting), { alive: () => true })).rejects.toBe(
      starting,
    );
    await vi.advanceTimersByTimeAsync(200_000);
    await never;

    const refused = new Error("no");
    await expect(whenAgentReady(() => Promise.reject(refused), { alive: () => true })).rejects.toBe(refused);

    const left = expect(
      whenAgentReady(() => Promise.reject(starting), { alive: () => false }),
    ).rejects.toBeInstanceOf(LeftScreen);
    await vi.advanceTimersByTimeAsync(4_000);
    await left;
  });
});
