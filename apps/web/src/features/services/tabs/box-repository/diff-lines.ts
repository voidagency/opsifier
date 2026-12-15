export type DiffLineKind = "added" | "removed" | "context" | "place" | "note";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
}

/** What the header says that the page says already: which file this is, and Git's own names for it. */
const REPEATED = /^(?:diff --git |index [0-9a-f]+\.\.|--- |\+\+\+ )/;

const kinds: Readonly<Record<string, DiffLineKind>> = {
  "+": "added",
  "-": "removed",
  "@": "place",
  "\\": "note",
};

/**
 * The lines of a unified diff, each with what it is. A line only counts as added or removed inside a
 * part that changed: in the header, `+++` and `---` are file names.
 */
export function readDiff(text: string): DiffLine[] {
  const lines = text.replace(/\n$/, "").split("\n");
  const start = lines.findIndex((line) => line.startsWith("@@"));
  const header = start === -1 ? lines : lines.slice(0, start);
  const body = start === -1 ? [] : lines.slice(start);
  return [
    ...header
      .filter((line) => line !== "" && !REPEATED.test(line))
      .map((line) => ({ kind: "note" as const, text: line })),
    ...body.map((line) => ({ kind: kinds[line.charAt(0)] ?? "context", text: line })),
  ];
}
