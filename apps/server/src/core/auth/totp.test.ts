import { TOTP } from "otpauth";
import { describe, expect, it } from "vitest";
import { CLOCK_OFFSET_MAX_STEPS, clockOffsetSteps, describeClockOffset, matchTotpStep } from "./totp";

/** A fixed key and moment, so every answer here is the same on every run. */
const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const NOW = Date.UTC(2026, 11, 1, 10, 24, 46);
const codeAt = (timestamp: number) => TOTP.generate({ secret: SECRET, timestamp });
const offsetOf = (code: string, maxSteps = CLOCK_OFFSET_MAX_STEPS) =>
  clockOffsetSteps(SECRET, code, { now: NOW, maxSteps });

describe("a phone whose clock is off", () => {
  it("is found in time steps, ahead or behind", () => {
    expect(offsetOf(codeAt(NOW + 60 * 60 * 1000))).toBe(120);
    expect(offsetOf(codeAt(NOW - 7 * 60 * 1000))).toBe(-14);
    expect(offsetOf(codeAt(NOW - 12 * 60 * 60 * 1000))).toBe(-1440);
  });

  it("is not looked for past the limit it is given", () => {
    expect(offsetOf(codeAt(NOW + 60 * 60 * 1000), 60)).toBeNull();
  });

  it("is never the answer for a code the usual check accepts", () => {
    const code = codeAt(NOW + 20_000);
    expect(matchTotpStep(SECRET, code, { now: NOW, afterStep: null })).not.toBeNull();
    expect(offsetOf(code)).toBeNull();
  });

  it("is not looked for in something that is not six digits", () => {
    expect(offsetOf("12345")).toBeNull();
    expect(offsetOf("12345a")).toBeNull();
    expect(offsetOf("")).toBeNull();
  });

  it("reads in minutes, then in hours rounded to five minutes", () => {
    expect(describeClockOffset(2)).toBe("1 min");
    expect(describeClockOffset(-14)).toBe("7 min");
    expect(describeClockOffset(119)).toBe("1 h");
    expect(describeClockOffset(120)).toBe("1 h");
    expect(describeClockOffset(181)).toBe("1 h 30 min");
    expect(describeClockOffset(-1440)).toBe("12 h");
  });
});
