import { describe, expect, it } from "vitest";
import { createApiKeyRequest, MAX_KEY_MODELS } from "./access";
import {
  createSandboxRequest,
  defaultSandboxRules,
  MAX_SANDBOX_HOURS,
  MAX_SANDBOXES,
  sandboxRules,
  saveSandboxModelRequest,
  saveSandboxRulesRequest,
} from "./sandbox";

describe("what is asked of sandboxes", () => {
  it("starts turned off, within what a panel holds", () => {
    expect(defaultSandboxRules.on).toBe(false);
    expect(sandboxRules.safeParse(defaultSandboxRules).success).toBe(true);
    for (const wrong of [
      { limit: 0 },
      { limit: MAX_SANDBOXES + 1 },
      { maxHours: MAX_SANDBOX_HOURS + 1 },
      { defaultHours: 0 },
      { defaultHours: 1.5 },
    ]) {
      expect([wrong, saveSandboxRulesRequest.safeParse(wrong).success]).toEqual([wrong, false]);
    }
    expect(saveSandboxRulesRequest.parse({ maxHours: MAX_SANDBOX_HOURS })).toEqual({ maxHours: 72 });
  });

  it("wants to be told what changes, and nothing it does not know", () => {
    expect(saveSandboxRulesRequest.safeParse({}).success).toBe(false);
    expect(saveSandboxRulesRequest.safeParse({ on: undefined }).success).toBe(false);
    expect(saveSandboxRulesRequest.safeParse({ on: true, forever: true }).success).toBe(false);
    // A project is chosen with what each service is held to by default.
    expect(saveSandboxModelRequest.parse({})).toEqual({});
    expect(saveSandboxModelRequest.safeParse({ memoryMb: 0 }).success).toBe(false);
    expect(saveSandboxModelRequest.safeParse({ cpus: 0 }).success).toBe(false);
  });

  it("takes a project and a time, and never what the copy is made of", () => {
    expect(createSandboxRequest.parse({ model: "shop", hours: 3, requestKey: "ticket-12" })).toEqual({
      model: "shop",
      hours: 3,
      requestKey: "ticket-12",
    });
    for (const wrong of [
      {},
      { model: "Shop!" },
      { model: "shop", hours: MAX_SANDBOX_HOURS + 1 },
      { model: "shop", hours: 0 },
      { model: "shop", closedNetwork: false },
      { model: "shop", name: "mine" },
      { model: "shop", memoryMb: 64_000 },
    ]) {
      expect([wrong, createSandboxRequest.safeParse(wrong).success]).toEqual([wrong, false]);
    }
  });

  it("has a key of its own, which is for nothing else", () => {
    const key = { name: "tries", sandboxModels: ["shop"] };
    expect(createApiKeyRequest.parse(key)).toEqual({
      name: "tries",
      level: "read",
      pipeline: false,
      sandboxModels: ["shop"],
      projects: null,
      expiresInDays: 90,
    });
    for (const wrong of [
      { ...key, sandboxModels: [] },
      { ...key, projects: ["shop"] },
      { ...key, pipeline: true, projects: ["shop"] },
      { ...key, sandboxModels: Array.from({ length: MAX_KEY_MODELS + 1 }, (_, index) => `shop-${index}`) },
    ]) {
      expect([wrong, createApiKeyRequest.safeParse(wrong).success]).toEqual([wrong, false]);
    }
  });
});
