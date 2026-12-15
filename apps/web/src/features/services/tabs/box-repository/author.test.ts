// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { rememberAuthor, rememberedAuthor } from "./author";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("who signs the commits", () => {
  it("is remembered for each person apart", () => {
    rememberAuthor("u1", { name: "Sam Example", email: "sam@example.com" });
    expect(rememberedAuthor("u1")).toEqual({ name: "Sam Example", email: "sam@example.com" });
    expect(rememberedAuthor("u2")).toBeNull();
  });

  it("is nobody when what was kept can't be read", () => {
    localStorage.setItem("opsifier.commit-author.u1", "{not json");
    expect(rememberedAuthor("u1")).toBeNull();
    localStorage.setItem("opsifier.commit-author.u1", JSON.stringify({ name: "Sam" }));
    expect(rememberedAuthor("u1")).toBeNull();
  });

  it("is asked for again where the browser keeps nothing", () => {
    const refuse = () => {
      throw new DOMException("Storage is off", "SecurityError");
    };
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(refuse);
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(refuse);
    expect(() => rememberAuthor("u1", { name: "Sam", email: "sam@example.com" })).not.toThrow();
    expect(rememberedAuthor("u1")).toBeNull();
  });
});
