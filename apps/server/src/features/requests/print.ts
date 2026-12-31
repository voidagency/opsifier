import { createHash } from "node:crypto";

/** A box left alone and a field nobody filled in say the same. */
const saysNothing = (value: unknown): boolean => value === undefined || value === null || value === false;

/** The same words for the same meaning, whichever the order they were written in. */
function meaning(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(meaning);
  }
  return typeof value === "object" && value !== null
    ? Object.entries(value)
        .filter(([, each]) => !saysNothing(each))
        .sort(([one], [other]) => (one < other ? -1 : 1))
        .map(([name, each]) => [name, meaning(each)])
    : value;
}

/** How it is asked for, and what a panel adds for its node, are no part of what is asked for. */
const ASIDE = new Set(["requestKey", "dryRun", "made"]);

/** What two requests have in common when they ask for the same thing. */
export function printOf(parts: readonly string[], body: Readonly<Record<string, unknown>>): string {
  const asked = Object.fromEntries(Object.entries(body).filter(([name]) => !ASIDE.has(name)));
  return createHash("sha256")
    .update(JSON.stringify([parts, meaning(asked)]))
    .digest("hex");
}
