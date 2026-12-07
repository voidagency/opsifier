import { describe, expect, it } from "vitest";
import { canOpenSites } from "./sites";

describe("opening the sites of a panel's services", () => {
  it("offers them on a panel whose services really run", () => {
    expect(canOpenSites({ data: { simulated: false }, isPending: false })).toBe(true);
  });

  it("hides them on a simulated panel, where their addresses lead nowhere", () => {
    expect(canOpenSites({ data: { simulated: true }, isPending: false })).toBe(false);
  });

  it("waits for the panel's answer, so that they never flash on a simulated panel", () => {
    expect(canOpenSites({ data: undefined, isPending: true })).toBe(false);
  });

  it("offers them when the panel's answer cannot be read", () => {
    expect(canOpenSites({ data: undefined, isPending: false })).toBe(true);
  });
});
