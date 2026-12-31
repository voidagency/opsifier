import type { StudioModel } from "@opsifier/contract";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createServerStore } from "../../lib/servers";

const phone = vi.hoisted(() => ({ kept: new Map<string, string>(), confirm: vi.fn() }));

vi.mock("../../ui/kit/menu", () => ({ confirm: phone.confirm }));
vi.mock("../../state/storage", () => ({
  serverStore: createServerStore(
    {
      getItem: async (key) => phone.kept.get(key) ?? null,
      setItem: async (key, value) => void phone.kept.set(key, value),
      removeItem: async (key) => void phone.kept.delete(key),
    },
    {
      get: async (key) => phone.kept.get(key) ?? null,
      set: async (key, value) => void phone.kept.set(key, value),
      remove: async (key) => void phone.kept.delete(key),
    },
  ),
}));

const { serverStore } = await import("../../state/storage");
const { agreesToProvider } = await import("./provider");

const t = ((key: string, values?: Record<string, unknown>) =>
  values === undefined ? key : `${key} ${JSON.stringify(values)}`) as never;
const outside: StudioModel = { profile: "large", name: "Large", host: "api.example.com", private: false };
const inside: StudioModel = { profile: "own", name: "Small", host: "10.0.0.5", private: true };
const asks = (model: StudioModel | null) => agreesToProvider(t, "one", model);
const bodies = () => phone.confirm.mock.calls.map(([, question]) => (question as { body: string }).body);

const signIn = () =>
  serverStore.save(
    {
      id: "one",
      origin: "https://panel.example.com",
      host: "panel.example.com",
      email: "someone@example.com",
      role: "admin",
      expiresAt: "2027-01-01T00:00:00.000Z",
    },
    "session",
  );

describe("a message for a model at an outside provider", () => {
  beforeEach(async () => {
    phone.kept.clear();
    phone.confirm.mockReset();
    await signIn();
  });

  it("asks nothing when the model runs on one's own machines", async () => {
    expect(await asks(inside)).toBe(true);
    expect(phone.confirm).not.toHaveBeenCalled();
  });

  it("asks each time while nothing says which model reads it, whatever was agreed to before", async () => {
    phone.confirm.mockResolvedValue(true);
    await asks(outside);
    phone.confirm.mockClear();
    expect(await asks(null)).toBe(true);
    phone.confirm.mockResolvedValue(false);
    expect(await asks(null)).toBe(false);
    expect(bodies()).toEqual(["studio.model.outsideUnknown", "studio.model.outsideUnknown"]);
  });

  it("names the provider and asks once", async () => {
    phone.confirm.mockResolvedValue(true);
    expect(await asks(outside)).toBe(true);
    expect(await asks(outside)).toBe(true);
    expect(phone.confirm).toHaveBeenCalledTimes(1);
    expect(phone.confirm.mock.calls[0]?.[1]).toMatchObject({
      body: 'studio.model.outsideBody {"provider":"api.example.com"}',
    });
  });

  it("sends nothing without a yes, and asks again", async () => {
    phone.confirm.mockResolvedValue(false);
    expect(await asks(outside)).toBe(false);
    expect(await asks(outside)).toBe(false);
    expect(phone.confirm).toHaveBeenCalledTimes(2);
  });

  it("asks for each provider, by the model's name when its address is not known", async () => {
    phone.confirm.mockResolvedValue(true);
    await asks(outside);
    await asks({ ...outside, host: null });
    expect(phone.confirm).toHaveBeenCalledTimes(2);
    expect(phone.confirm.mock.calls[1]?.[1]).toMatchObject({
      body: 'studio.model.outsideBody {"provider":"Large"}',
    });
  });

  it("asks again once the server was signed out of, or signed in to again", async () => {
    phone.confirm.mockResolvedValue(true);
    await asks(outside);
    await serverStore.touch("one");
    expect(await serverStore.agreedTo("one", "api.example.com")).toBe(true);
    await signIn();
    expect(await serverStore.agreedTo("one", "api.example.com")).toBe(false);
    await asks(outside);
    await serverStore.remove("one");
    expect(await serverStore.agreedTo("one", "api.example.com")).toBe(false);
    expect([...phone.kept.values()].join()).not.toContain("api.example.com");
  });
});
