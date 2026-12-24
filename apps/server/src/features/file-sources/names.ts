import { lstat } from "node:fs/promises";
import { childOf } from "../../core/paths";

/** Looked for at the same time. */
const AT_ONCE = 64;

/**
 * A name as it is on the disk. rsync writes the bytes that make no text as `\#351`, and says the same of a
 * name that really has that in it, so nothing is lost on the way: a name nobody can type is still exact.
 */
export const bytesOf = (name: string): Buffer =>
  Buffer.concat(
    name
      .split(/\\#(\d{3})/)
      .map((part, index) =>
        index % 2 === 0 ? Buffer.from(part) : Buffer.from([Number.parseInt(part, 8) & 0xff]),
      ),
  );

/** What stands for itself in one of rsync's patterns. A backslash only means something next to the others. */
function patternOf(name: string): Buffer {
  const bytes = bytesOf(name).toString("latin1");
  return Buffer.from(/[*?[]/.test(bytes) ? bytes.replace(/[\\*?[]/g, "\\$&") : bytes, "latin1");
}

/**
 * Rules that put these names at risk (`R`), for a file rsync reads up to each NUL. With every other name
 * protected after them, a deletion takes these and nothing else, and only while they are still not there.
 */
export const deletionRules = (names: readonly string[]): Buffer =>
  Buffer.concat(names.flatMap((name) => [Buffer.from("R /"), patternOf(name), Buffer.from([0])]));

/**
 * Of names that are new there, those that something else has here: a file or a link where a folder comes,
 * or a link where a file does. rsync takes it away to make room, and neither says so nor counts it.
 */
export async function takenNames(directory: string, names: readonly string[]): Promise<string[]> {
  const taken: string[] = [];
  for (let from = 0; from < names.length; from += AT_ONCE) {
    const some = names.slice(from, from + AT_ONCE);
    const found = await Promise.all(
      some.map((name) =>
        // With its last slash, a link would be followed.
        lstat(childOf(directory, bytesOf(name.replace(/\/$/, "")))).catch(() => null),
      ),
    );
    // A folder in the way is another matter: what is in it is listed as only here.
    taken.push(...some.filter((_, index) => found[index]?.isDirectory() === false));
  }
  return taken;
}
