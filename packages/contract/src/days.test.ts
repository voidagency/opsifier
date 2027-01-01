import { describe, expect, it } from "vitest";
import { dateThere, dayThere, isDate, isDayStart } from "./days";

describe("a day, where a zone is", () => {
  const told = (date: string, timeZone: string) => {
    const { begins, ends } = dayThere(date, timeZone);
    expect([isDayStart(begins, timeZone), isDayStart(ends, timeZone)]).toEqual([true, true]);
    expect([dateThere(begins, timeZone), dateThere(ends - 1, timeZone)]).toEqual([date, date]);
    return [new Date(begins).toISOString(), (ends - begins) / 3_600_000];
  };

  it("begins and ends by the clocks there, as long as they make it", () => {
    expect(told("2026-12-31", "UTC")).toEqual(["2026-12-31T00:00:00.000Z", 24]);
    expect(told("2026-12-31", "Europe/Paris")).toEqual(["2026-12-30T23:00:00.000Z", 24]);
    expect(told("2026-12-31", "Pacific/Kiritimati")).toEqual(["2026-12-30T10:00:00.000Z", 24]);
    expect(told("2026-12-31", "Pacific/Pago_Pago")).toEqual(["2026-12-31T11:00:00.000Z", 24]);
    // They go forward, then back.
    expect(told("2026-03-29", "Europe/Paris")).toEqual(["2026-03-28T23:00:00.000Z", 23]);
    expect(told("2026-10-25", "Europe/Paris")).toEqual(["2026-10-24T22:00:00.000Z", 25]);
    // Here they skip midnight itself.
    expect(told("2026-09-06", "America/Santiago")).toEqual(["2026-09-06T04:00:00.000Z", 23]);
  });

  it("does not begin in the middle of another", () => {
    const { begins } = dayThere("2026-12-31", "Europe/Paris");
    expect(
      [begins + 1000, begins - 1000, begins + 3_600_000].map((at) => isDayStart(at, "Europe/Paris")),
    ).toEqual([false, false, false]);
  });

  it("is a real one", () => {
    expect(["2026-12-31", "2028-02-29"].map(isDate)).toEqual([true, true]);
    for (const wrong of ["2026-02-30", "31/12/2026", "yesterday", "", "2026-12-31T00:00:00Z"]) {
      expect(isDate(wrong), wrong).toBe(false);
    }
  });
});
