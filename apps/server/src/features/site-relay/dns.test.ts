import { beforeEach, describe, expect, it, vi } from "vitest";

const asked = vi.hoisted(() => ({ four: vi.fn(), six: vi.fn() }));

vi.mock("node:dns/promises", () => ({
  Resolver: class {
    resolve4 = asked.four;
    resolve6 = asked.six;
  },
}));

const { resolveHost } = await import("./dns");

const failing = (code: string) => () => Promise.reject(Object.assign(new Error(code), { code }));

beforeEach(() => {
  asked.four.mockReset().mockResolvedValue(["192.0.2.1"]);
  asked.six.mockReset().mockResolvedValue(["2001:db8::1"]);
});

describe("where a name leads", () => {
  it("is every address of both kinds", async () => {
    expect(await resolveHost("shop.example.com")).toEqual({
      addresses: ["192.0.2.1", "2001:db8::1"],
      complete: true,
    });
  });

  it("is known when a name has no address of one kind, or none at all", async () => {
    asked.six.mockImplementation(failing("ENODATA"));
    expect(await resolveHost("shop.example.com")).toEqual({ addresses: ["192.0.2.1"], complete: true });
    asked.four.mockImplementation(failing("ENOTFOUND"));
    expect(await resolveHost("shop.example.com")).toEqual({ addresses: [], complete: true });
  });

  it("says when one kind was left unanswered", async () => {
    asked.four.mockImplementation(failing("ETIMEOUT"));
    expect(await resolveHost("shop.example.com")).toEqual({ addresses: ["2001:db8::1"], complete: false });
    asked.six.mockImplementation(failing("ENODATA"));
    expect(await resolveHost("shop.example.com")).toBeNull();
    asked.six.mockImplementation(failing("ESERVFAIL"));
    expect(await resolveHost("shop.example.com")).toBeNull();
  });

  it("is an address itself, without asking", async () => {
    expect(await resolveHost("192.0.2.9")).toEqual({ addresses: ["192.0.2.9"], complete: true });
    expect(asked.four).not.toHaveBeenCalled();
  });
});
