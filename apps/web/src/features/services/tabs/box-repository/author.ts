import type { CommitBoxRepositoryRequest } from "@opsifier/contract";

export type CommitAuthor = CommitBoxRepositoryRequest["author"];

const keyOf = (userId: string) => `opsifier.commit-author.${userId}`;

/** The name and address this person last made a commit with, in this browser. */
export function rememberedAuthor(userId: string): CommitAuthor | null {
  try {
    const stored = JSON.parse(localStorage.getItem(keyOf(userId)) ?? "null") as Partial<CommitAuthor> | null;
    return typeof stored?.name === "string" && typeof stored.email === "string"
      ? { name: stored.name, email: stored.email }
      : null;
  } catch {
    return null;
  }
}

export function rememberAuthor(userId: string, { name, email }: CommitAuthor): void {
  try {
    localStorage.setItem(keyOf(userId), JSON.stringify({ name, email }));
  } catch {
    // A private window may keep nothing. It is asked again next time.
  }
}
