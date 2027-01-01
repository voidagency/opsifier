import { describe, expect, it } from "vitest";
import { createApiKeyRequest } from "./access";
import {
  clockIn,
  defaultQuietHours,
  isQuiet,
  pipelineSettings,
  type QuietHours,
  quietHours,
  savePipelineRequest,
  saveServiceEnvironmentRequest,
} from "./pipeline";

const hours = (more: Partial<QuietHours> = {}): QuietHours => ({
  days: [1, 2, 3, 4, 5],
  from: "08:00",
  to: "19:00",
  timeZone: "UTC",
  ...more,
});
// 5 January 2026 is a Monday.
const at = (day: number, time: string): number =>
  Date.parse(`2026-01-${String(4 + day).padStart(2, "0")}T${time}:00Z`);
const quietAt = (saved: QuietHours, times: Array<[number, string]>) =>
  times.map(([day, time]) => isQuiet(saved, at(day, time)));

describe("the hours at which a pipeline waits", () => {
  it("begin and end on the minute, on the days that were picked", () => {
    expect(
      quietAt(hours(), [
        [1, "07:59"],
        [1, "08:00"],
        [5, "18:59"],
        [5, "19:00"],
        [6, "12:00"],
        [7, "12:00"],
      ]),
    ).toEqual([false, true, true, false, false, false]);
  });

  it("go past midnight, into the day after the one that was picked", () => {
    const night = hours({ days: [5, 7], from: "22:00", to: "06:00" });
    expect(
      quietAt(night, [
        [5, "21:59"],
        [5, "22:00"],
        [6, "05:59"],
        [6, "06:00"],
        [6, "23:00"],
        [7, "05:00"],
        [7, "23:59"],
        [8, "05:59"],
        [8, "22:30"],
      ]),
    ).toEqual([false, true, true, false, false, false, true, true, false]);
  });

  it("last until midnight when they end there", () => {
    const evening = hours({ days: [1], from: "18:00", to: "00:00" });
    expect(
      quietAt(evening, [
        [1, "17:59"],
        [1, "23:59"],
        [2, "00:00"],
      ]),
    ).toEqual([false, true, false]);
  });

  it("are read on the clocks of their own time zone, summer time and its day included", () => {
    const tokyo = hours({ days: [2], from: "00:00", to: "01:00", timeZone: "Asia/Tokyo" });
    expect(isQuiet(tokyo, at(1, "15:30"))).toBe(true);
    expect(isQuiet(tokyo, at(2, "00:30"))).toBe(false);

    const paris = hours({ timeZone: "Europe/Paris" });
    // Eight in the morning there is seven in winter and six in summer, in UTC.
    expect(isQuiet(paris, Date.parse("2026-01-05T06:59:00Z"))).toBe(false);
    expect(isQuiet(paris, Date.parse("2026-01-05T07:00:00Z"))).toBe(true);
    expect(isQuiet(paris, Date.parse("2026-07-06T05:59:00Z"))).toBe(false);
    expect(isQuiet(paris, Date.parse("2026-07-06T06:00:00Z"))).toBe(true);
  });

  it("know midnight as the first minute of the day", () => {
    expect(clockIn("UTC", at(1, "00:00"))).toEqual({ day: 1, minute: 0 });
    expect(clockIn("UTC", at(7, "23:59"))).toEqual({ day: 7, minute: 1439 });
  });

  it("are working hours until somebody says otherwise, in a zone everyone writes the same way", () => {
    expect(defaultQuietHours("Europe/Paris")).toEqual(hours({ timeZone: "Europe/Paris" }));
    expect(quietHours.parse(hours({ timeZone: "Etc/UTC" })).timeZone).toBe("UTC");
  });

  it("are refused when they make no sense", () => {
    const wrong: Array<Partial<Record<keyof QuietHours, unknown>>> = [
      { days: [] },
      { days: [1, 1] },
      { days: [0] },
      { days: [8] },
      { from: "8:00" },
      { from: "24:00" },
      { to: "08:00" },
      { timeZone: "Mars/Base" },
    ];
    for (const part of wrong) {
      expect([part, quietHours.safeParse({ ...hours(), ...part }).success]).toEqual([part, false]);
    }
  });
});

describe("what is asked of delivery pipelines", () => {
  it("is only what changes of the panel's settings, and says something", () => {
    expect(savePipelineRequest.parse({ on: true })).toEqual({ on: true });
    expect(savePipelineRequest.parse({ quietHours: null })).toEqual({ quietHours: null });
    expect(savePipelineRequest.safeParse({ on: true, quietHours: null }).success).toBe(true);
    expect(savePipelineRequest.safeParse({}).success).toBe(false);
    // A name nobody knows is not taken for « nothing to change ».
    expect(savePipelineRequest.safeParse({ on: true, hours: null }).success).toBe(false);
    expect(savePipelineRequest.safeParse({ on: null }).success).toBe(false);
  });

  it("is said whole of a service: what is missing is never guessed", () => {
    expect(saveServiceEnvironmentRequest.safeParse({}).success).toBe(false);
    expect(saveServiceEnvironmentRequest.safeParse({ environment: null }).success).toBe(true);
    expect(saveServiceEnvironmentRequest.safeParse({ environment: "test" }).success).toBe(false);
  });

  it("names the projects of a pipeline's key, and changes nothing for the other keys", () => {
    const parsed = createApiKeyRequest.safeParse({ name: "courier", pipeline: true });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map(({ path }) => path)).toEqual([["projects"]]);
    expect(createApiKeyRequest.parse({ name: "courier", pipeline: true, projects: ["shop"] })).toEqual({
      name: "courier",
      level: "read",
      pipeline: true,
      sandboxModels: null,
      projects: ["shop"],
      expiresInDays: 90,
    });
    expect(createApiKeyRequest.parse({ name: "agent", level: "write" })).toMatchObject({
      level: "write",
      pipeline: false,
      sandboxModels: null,
      projects: null,
    });
  });

  it("answers off and empty for a panel where nobody has said anything", () => {
    expect(
      pipelineSettings.safeParse({
        on: false,
        quietHours: null,
        quietNow: false,
        changedBy: null,
        changedAt: null,
        projects: [],
      }).success,
    ).toBe(true);
  });
});
