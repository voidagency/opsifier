/** A panel the app is signed in to. Its session is kept apart, in the phone's secure store. */
export interface ServerRecord {
  id: string;
  /** `https://panel.example.com` */
  origin: string;
  /** `panel.example.com` */
  host: string;
  email: string;
  role: string;
  /** When the session ends unless used: 30 days on a recent panel, renewed as it is used. */
  expiresAt: string;
  addedAt: string;
  lastUsedAt: string;
  /** The outside AI providers the person agreed to send messages to, from this server's Studio. */
  providers?: string[];
}

/** The phone's ordinary storage, for what is not secret: AsyncStorage. */
export interface KeyValueStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

/** The Keychain or the Keystore, for the sessions. */
export interface SecretStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

const LIST_KEY = "opsifier.servers.v1";
const tokenKey = (id: string) => `session.${id}`;

function isRecord(value: unknown): value is ServerRecord {
  const record = value as Partial<ServerRecord> | null;
  return (
    typeof record === "object" &&
    record !== null &&
    ["id", "origin", "host", "email", "role", "expiresAt", "addedAt", "lastUsedAt"].every(
      (field) => typeof (record as Record<string, unknown>)[field] === "string",
    )
  );
}

export function createServerStore(storage: KeyValueStore, secrets: SecretStore, now = () => Date.now()) {
  async function read(): Promise<ServerRecord[]> {
    const raw = await storage.getItem(LIST_KEY);
    if (raw === null) {
      return [];
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter(isRecord) : [];
    } catch {
      return [];
    }
  }

  async function write(records: ServerRecord[]): Promise<void> {
    await storage.setItem(LIST_KEY, JSON.stringify(records));
  }

  return {
    /** The most recently used first. */
    async list(): Promise<ServerRecord[]> {
      return (await read()).sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
    },

    async get(id: string): Promise<ServerRecord | undefined> {
      return (await read()).find((record) => record.id === id);
    },

    /** Adds the server, or signs it in again, with the session the panel just handed over. */
    async save(
      server: Omit<ServerRecord, "addedAt" | "lastUsedAt" | "providers">,
      token: string,
    ): Promise<ServerRecord> {
      const records = await read();
      const stamp = new Date(now()).toISOString();
      const previous = records.find((record) => record.id === server.id);
      const record: ServerRecord = { ...server, addedAt: previous?.addedAt ?? stamp, lastUsedAt: stamp };
      // The session first: a server listed without one only asks to sign in again.
      await secrets.set(tokenKey(server.id), token);
      await write([...records.filter((entry) => entry.id !== server.id), record]);
      return record;
    },

    async token(id: string): Promise<string | null> {
      return secrets.get(tokenKey(id));
    },

    async touch(id: string): Promise<void> {
      const records = await read();
      const stamp = new Date(now()).toISOString();
      await write(records.map((record) => (record.id === id ? { ...record, lastUsedAt: stamp } : record)));
    },

    async agreedTo(id: string, provider: string): Promise<boolean> {
      return (await read()).find((record) => record.id === id)?.providers?.includes(provider) === true;
    },

    /** Kept with the server: signing out of it forgets this too. */
    async agreeTo(id: string, provider: string): Promise<void> {
      const records = await read();
      await write(
        records.map((record) =>
          record.id === id
            ? { ...record, providers: [...new Set([...(record.providers ?? []), provider])] }
            : record,
        ),
      );
    },

    /** Forgets the session the panel no longer accepts, and keeps the server to sign in again. */
    async forgetSession(id: string): Promise<void> {
      await secrets.remove(tokenKey(id));
    },

    /** Forgets the server and its session. */
    async remove(id: string): Promise<void> {
      await secrets.remove(tokenKey(id));
      await write((await read()).filter((record) => record.id !== id));
    },
  };
}

export type ServerStore = ReturnType<typeof createServerStore>;
