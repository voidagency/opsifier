import { heldMessageId } from "@opsifier/contract";

/** What the address of the page says: what was looked for, and the message opened from the list. */
export interface MailSearch {
  search?: string;
  message?: string;
}

/** The router reads `1234` in an address as a number, and that can be looked for. */
const textOf = (value: unknown): string =>
  typeof value === "string" || typeof value === "number" ? String(value) : "";

export function readMailSearch(raw: Record<string, unknown>): MailSearch {
  const search = textOf(raw.search).slice(0, 200);
  const message = textOf(raw.message);
  return {
    ...(search === "" ? {} : { search }),
    ...(heldMessageId.safeParse(message).success ? { message } : {}),
  };
}
