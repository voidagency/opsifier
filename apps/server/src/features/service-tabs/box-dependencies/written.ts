import { isMap, isScalar, parseDocument } from "yaml";

/**
 * Changing a version in a file people keep under version control, and nothing else: its order, its
 * indentation and its comments stay as they wrote them.
 */

/** A text in a file, by the keys that lead to it. */
export interface Written {
  path: readonly string[];
  value: string;
  /** Where it stands in the file, its quotes included. */
  start: number;
  end: number;
}

const JSON_TOKEN = /"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g;

/** Every text of a JSON file. None when it is not one. */
export function textsInJson(raw: string): Written[] {
  try {
    JSON.parse(raw);
  } catch {
    return [];
  }
  const found: Written[] = [];
  /** The objects and lists that are open, each with the key or the position it is at. */
  const open: Array<{ list: boolean; at: string | null }> = [];
  for (const { 0: token, index } of raw.matchAll(JSON_TOKEN)) {
    const inside = open.at(-1);
    if (token === "{" || token === "[") {
      open.push({ list: token === "[", at: token === "[" ? "0" : null });
    } else if (token === "}" || token === "]") {
      open.pop();
    } else if (inside !== undefined && token === ",") {
      inside.at = inside.list ? String(Number(inside.at) + 1) : null;
    } else if (token.startsWith('"')) {
      const value = JSON.parse(token) as string;
      if (inside?.at === null) {
        inside.at = value;
      } else {
        found.push({
          path: open.map(({ at }) => at ?? ""),
          value,
          start: index,
          end: index + token.length,
        });
      }
    }
  }
  return found;
}

/** The texts of one map at the top of a YAML file. None when there is no such map. */
export function textsInYaml(raw: string, key: string): Written[] {
  const map = parseDocument(raw).get(key);
  return !isMap(map)
    ? []
    : map.items.flatMap(({ key: name, value }) =>
        isScalar(name) && isScalar(value) && value.range != null
          ? [
              {
                path: [key, String(name.value)],
                value: String(value.value),
                start: value.range[0],
                end: value.range[1],
              },
            ]
          : [],
      );
}

/** Written the way the one it replaces was: between the same quotes, or without any. */
function inQuotesOf(old: string, value: string): string {
  return old.startsWith('"') ? JSON.stringify(value) : old.startsWith("'") ? `'${value}'` : value;
}

/** The same file with some of its texts replaced where they stand. */
export function rewritten(
  raw: string,
  changes: ReadonlyArray<{ text: Pick<Written, "start" | "end">; value: string }>,
): string {
  return [...changes]
    .sort((a, b) => b.text.start - a.text.start)
    .reduce(
      (file, { text: { start, end }, value }) =>
        `${file.slice(0, start)}${inQuotesOf(file.slice(start, end), value)}${file.slice(end)}`,
      raw,
    );
}
