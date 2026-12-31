import { describe, expect, it } from "vitest";
import {
  elapsed,
  formatBytes,
  formatDuration,
  formatMoment,
  formatPercent,
  formatRelative,
  formatUntil,
} from "./format";

describe("figures as each language writes them", () => {
  it("writes sizes in powers of 1024, with French units in French", () => {
    expect(formatBytes(512, "en")).toBe("512 B");
    expect(formatBytes(1536, "en")).toBe("1.5 KB");
    expect(formatBytes(1536, "fr")).toBe("1,5 Ko");
    expect(formatBytes(8 * 1024 ** 3, "fr")).toBe("8 Go");
    expect(formatBytes(250 * 1024 ** 3, "en")).toBe("250 GB");
    expect(formatBytes(null, "en")).toBeNull();
  });

  it("writes a percentage with the space French puts before the sign", () => {
    expect(formatPercent(42.4, "en")).toBe("42%");
    expect(formatPercent(42.6, "fr")).toBe("43 %");
    expect(formatPercent(null, "fr")).toBeNull();
  });

  it("says how long ago something happened", () => {
    const now = Date.parse("2026-12-03T12:00:00Z");
    expect(formatRelative("2026-12-03T11:59:30Z", "en", now)).toBe("just now");
    expect(formatRelative("2026-12-03T11:55:00Z", "en", now)).toBe("5 min ago");
    expect(formatRelative("2026-12-03T09:00:00Z", "fr", now)).toBe("il y a 3 h");
    expect(formatRelative("2026-12-01T12:00:00Z", "fr", now)).toBe("il y a 2 j");
    expect(formatRelative("not a date", "en", now)).toBe("not a date");
  });

  it("says how long something took", () => {
    expect(formatDuration(42_000, "en")).toBe("42 s");
    expect(formatDuration(185_000, "fr")).toBe("3 min 5 s");
    expect(formatDuration(4_320_000, "en")).toBe("1 h 12 min");
  });

  it("measures to now while the work is still going", () => {
    const now = Date.parse("2026-12-03T12:00:10Z");
    expect(elapsed("2026-12-03T12:00:00Z", null, now)).toBe(10_000);
    expect(elapsed("2026-12-03T12:00:00Z", "2026-12-03T12:00:03Z", now)).toBe(3_000);
    expect(elapsed(null, null, now)).toBeNull();
  });
});

describe("how long before something ends", () => {
  const now = Date.parse("2026-12-31T12:00:00Z");

  it("counts in minutes, then in hours", () => {
    expect(formatUntil("2026-12-31T12:25:00Z", "en", now)).toBe("in 25 min");
    expect(formatUntil("2026-12-31T12:59:40Z", "en", now)).toBe("in 1 h");
    expect(formatUntil("2027-01-01T11:10:00Z", "fr", now)).toBe("dans 23 h");
  });

  it("never says that it has ended already", () => {
    expect(formatUntil("2026-12-31T11:59:00Z", "fr", now)).toBe("dans 1 min");
    expect(formatUntil("soon", "fr", now)).toBe("soon");
  });
});

describe("a day and its hour", () => {
  const now = new Date(2026, 11, 29, 15, 0).getTime();

  it("leaves the year out while it is this one", () => {
    const text = formatMoment(new Date(2026, 11, 30, 2, 0).toISOString(), "en", now);
    expect(text).toContain("30 Dec");
    expect(text).toContain("02:00");
    expect(text).not.toContain("2026");
    expect(formatMoment(new Date(2027, 0, 2, 2, 0).toISOString(), "en", now)).toContain("2027");
  });

  it("gives back what is not a date", () => {
    expect(formatMoment("soon", "fr", now)).toBe("soon");
  });
});
