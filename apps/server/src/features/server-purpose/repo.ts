import { allowlistKind, serverPurpose } from "@opsifier/contract";
import { z } from "zod";
import type { DbHandle } from "../../core/db";
import { getSetting, putSetting } from "../system/repo";

const SETTING_KEY = "server_protection";

const storedUser = z.object({
  id: z.string(),
  username: z.string(),
  /** bcrypt, the only form the proxy ever needs. The password itself is never stored. */
  passwordHash: z.string(),
  createdAt: z.iso.datetime(),
});
export type StoredUser = z.infer<typeof storedUser>;

const storedAllowlistEntry = z.object({
  id: z.string(),
  project: z.string(),
  service: z.string(),
  kind: allowlistKind,
  value: z.string(),
  /** The one path a method is let through on. */
  path: z.string().optional(),
  createdAt: z.iso.datetime(),
});
export type StoredAllowlistEntry = z.infer<typeof storedAllowlistEntry>;

const protectionState = z.object({
  purpose: serverPurpose.nullable(),
  users: z.array(storedUser),
  allowlist: z.array(storedAllowlistEntry),
});
export type ProtectionState = z.infer<typeof protectionState>;

/** The kinds of exemption a panel of 0.25.0 or before can read. */
const FIRST_KINDS: ReadonlySet<StoredAllowlistEntry["kind"]> = new Set(["path", "ip"]);

const isFirstKind = (entry: StoredAllowlistEntry): boolean => FIRST_KINDS.has(entry.kind);

const laterAllowlistEntry = storedAllowlistEntry.extend({ position: z.number().int().nonnegative() });

/**
 * Each exemption read on its own: one this panel can't read, such as one of a kind a later version
 * added, is left out, and asks for the password again, instead of taking the whole row with it.
 */
function readable<T>(schema: z.ZodType<T>) {
  return z.array(z.unknown()).transform((items) =>
    items.flatMap((item) => {
      const parsed = schema.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    }),
  );
}

/**
 * Exemptions of a later kind, such as a method, are stored under a key of their own. A panel rolled
 * back to 0.25.0 or before takes a whole row for unreadable when `allowlist` holds a kind it doesn't
 * know, and the strictest state would lock every site of the server, production included. It drops
 * a key it doesn't know, so those exemptions only ask for the password again.
 */
const storedProtection = protectionState.extend({
  allowlist: readable(storedAllowlistEntry),
  /** Each with its place in the whole list, so the list reads back in the order it was written. */
  laterAllowlist: readable(laterAllowlistEntry).default([]),
});

const STRICTEST: ProtectionState = { purpose: null, users: [], allowlist: [] };

/** Nothing stored, or nothing readable, is the strictest state: no purpose, no credentials, no exemptions. */
export function readProtection(db: DbHandle): ProtectionState {
  const parsed = storedProtection.safeParse(getSetting(db, SETTING_KEY));
  if (!parsed.success) {
    return STRICTEST;
  }
  const { laterAllowlist, ...state } = parsed.data;
  const allowlist = [...state.allowlist];
  for (const { position, ...entry } of [...laterAllowlist].sort((a, b) => a.position - b.position)) {
    allowlist.splice(Math.min(position, allowlist.length), 0, entry);
  }
  return { ...state, allowlist };
}

export function saveProtection(db: DbHandle, state: ProtectionState, updatedAt: Date): void {
  const stored = {
    ...state,
    allowlist: state.allowlist.filter(isFirstKind),
    laterAllowlist: state.allowlist.flatMap((entry, position) =>
      isFirstKind(entry) ? [] : [{ ...entry, position }],
    ),
  };
  putSetting(db, SETTING_KEY, stored, updatedAt);
}

/** For the test harness, which runs as production unless a test says otherwise. Never used at runtime. */
export function seedProtection(db: DbHandle, purpose: ProtectionState["purpose"], updatedAt: Date): void {
  saveProtection(db, { ...STRICTEST, purpose }, updatedAt);
}
