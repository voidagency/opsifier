import { describe, expect, it } from "vitest";
import { createServerStore, type KeyValueStore, type SecretStore } from "./servers";

function memory() {
  const plain = new Map<string, string>();
  const secret = new Map<string, string>();
  const storage: KeyValueStore = {
    getItem: async (key) => plain.get(key) ?? null,
    setItem: async (key, value) => {
      plain.set(key, value);
    },
    removeItem: async (key) => {
      plain.delete(key);
    },
  };
  const secrets: SecretStore = {
    get: async (key) => secret.get(key) ?? null,
    set: async (key, value) => {
      secret.set(key, value);
    },
    remove: async (key) => {
      secret.delete(key);
    },
  };
  return { plain, secret, storage, secrets };
}

const server = (id: string) => ({
  id,
  origin: `https://${id}`,
  host: id,
  email: "ops@example.com",
  role: "admin",
  expiresAt: "2027-01-01T00:00:00.000Z",
});

describe("the servers the app is signed in to", () => {
  it("keeps the session in the secure store and nothing secret in plain storage", async () => {
    const { plain, secret, storage, secrets } = memory();
    const store = createServerStore(storage, secrets, () => Date.parse("2026-12-03T10:00:00Z"));
    await store.save(server("panel.example.com"), "tok_secret");
    expect(secret.get("session.panel.example.com")).toBe("tok_secret");
    expect([...plain.values()].join()).not.toContain("tok_secret");
    await expect(store.token("panel.example.com")).resolves.toBe("tok_secret");
  });

  it("lists the most recently used first", async () => {
    let clock = Date.parse("2026-12-03T10:00:00Z");
    const { storage, secrets } = memory();
    const store = createServerStore(storage, secrets, () => clock);
    await store.save(server("a.example.com"), "t1");
    clock += 1000;
    await store.save(server("b.example.com"), "t2");
    clock += 1000;
    await store.touch("a.example.com");
    expect((await store.list()).map((record) => record.id)).toEqual(["a.example.com", "b.example.com"]);
  });

  it("signs a server in again without losing when it was added", async () => {
    let clock = Date.parse("2026-12-03T10:00:00Z");
    const { storage, secrets } = memory();
    const store = createServerStore(storage, secrets, () => clock);
    await store.save(server("panel.example.com"), "old");
    clock += 60_000;
    const again = await store.save({ ...server("panel.example.com"), email: "new@example.com" }, "new");
    expect(again.addedAt).toBe("2026-12-03T10:00:00.000Z");
    expect(await store.list()).toHaveLength(1);
    await expect(store.token("panel.example.com")).resolves.toBe("new");
  });

  it("keeps a server whose session ended, and forgets one removed", async () => {
    const { storage, secrets } = memory();
    const store = createServerStore(storage, secrets);
    await store.save(server("a.example.com"), "t1");
    await store.save(server("b.example.com"), "t2");
    await store.forgetSession("a.example.com");
    await expect(store.token("a.example.com")).resolves.toBeNull();
    expect(await store.get("a.example.com")).toBeDefined();
    await store.remove("b.example.com");
    expect((await store.list()).map((record) => record.id)).toEqual(["a.example.com"]);
    await expect(store.token("b.example.com")).resolves.toBeNull();
  });

  it("reads a damaged list as empty rather than failing", async () => {
    const { plain, storage, secrets } = memory();
    plain.set("opsifier.servers.v1", "{not json");
    await expect(createServerStore(storage, secrets).list()).resolves.toEqual([]);
    const whole = {
      ...server("ok.example.com"),
      addedAt: "2026-12-01T00:00:00.000Z",
      lastUsedAt: "2026-12-02T00:00:00.000Z",
    };
    plain.set("opsifier.servers.v1", JSON.stringify([{ id: "half" }, whole]));
    await expect(createServerStore(storage, secrets).list()).resolves.toEqual([whole]);
  });
});
