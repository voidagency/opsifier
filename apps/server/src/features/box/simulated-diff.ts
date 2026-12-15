import { createHash } from "node:crypto";

/** Lines shown around a change. */
const CONTEXT = 3;
const MAX_SIGNS = 40;

/** The lines from `from` up to `to`, on one side of a change. */
interface Span {
  from: number;
  to: number;
}

interface Change {
  before: Span;
  after: Span;
}

const linesOf = (text: string | undefined): string[] =>
  text === undefined || text === "" ? [] : text.replace(/\n$/, "").split("\n");

/**
 * Where two texts differ. What is simulated only ever rewrites lines in place, which this finds one by
 * one. When lines came or went, everything between the first difference and the last is one change.
 */
function changesBetween(before: readonly string[], after: readonly string[]): Change[] {
  if (before.length === after.length) {
    const changes: Change[] = [];
    for (const [at, line] of before.entries()) {
      const last = changes.at(-1);
      if (line === after[at]) {
        continue;
      }
      if (last?.before.to === at) {
        last.before.to = at + 1;
        last.after.to = at + 1;
      } else {
        changes.push({ before: { from: at, to: at + 1 }, after: { from: at, to: at + 1 } });
      }
    }
    return changes;
  }
  const shortest = Math.min(before.length, after.length);
  let start = 0;
  while (start < shortest && before[start] === after[start]) {
    start += 1;
  }
  let end = 0;
  while (end < shortest - start && before.at(-1 - end) === after.at(-1 - end)) {
    end += 1;
  }
  return [
    {
      before: { from: start, to: before.length - end },
      after: { from: start, to: after.length - end },
    },
  ];
}

const rangeOf = ({ from, to }: Span): string => `${to === from ? from : from + 1},${to - from}`;

/** One change with the lines around it, in the unified format. */
function hunk(before: readonly string[], after: readonly string[], changes: readonly Change[]): string[] {
  const first = changes[0] as Change;
  const last = changes.at(-1) as Change;
  const lead = Math.min(CONTEXT, first.before.from);
  const trail = Math.min(CONTEXT, before.length - last.before.to);
  const body: string[] = [];
  let at = first.before.from - lead;
  for (const change of changes) {
    body.push(...before.slice(at, change.before.from).map((line) => ` ${line}`));
    body.push(...before.slice(change.before.from, change.before.to).map((line) => `-${line}`));
    body.push(...after.slice(change.after.from, change.after.to).map((line) => `+${line}`));
    at = change.before.to;
  }
  body.push(...before.slice(at, last.before.to + trail).map((line) => ` ${line}`));
  const old = { from: first.before.from - lead, to: last.before.to + trail };
  const fresh = { from: first.after.from - lead, to: last.after.to + trail };
  return [`@@ -${rangeOf(old)} +${rangeOf(fresh)} @@`, ...body];
}

/** What `git diff` prints about one file. `undefined` stands for a side that doesn't have it. */
export function differenceOf(path: string, before: string | undefined, after: string | undefined): string {
  if (before === after) {
    return "";
  }
  const [old, fresh] = [linesOf(before), linesOf(after)];
  const hunks: Change[][] = [];
  for (const change of changesBetween(old, fresh)) {
    const previous = hunks.at(-1);
    const gap = change.before.from - (previous?.at(-1)?.before.to ?? Number.NEGATIVE_INFINITY);
    if (previous !== undefined && gap <= CONTEXT * 2) {
      previous.push(change);
    } else {
      hunks.push([change]);
    }
  }
  const idOf = (text: string | undefined) =>
    text === undefined ? "0000000" : createHash("sha1").update(text).digest("hex").slice(0, 7);
  return `${[
    `diff --git a/${path} b/${path}`,
    ...(before === undefined ? ["new file mode 100644"] : []),
    ...(after === undefined ? ["deleted file mode 100644"] : []),
    `index ${idOf(before)}..${idOf(after)}${before === undefined || after === undefined ? "" : " 100644"}`,
    before === undefined ? "--- /dev/null" : `--- a/${path}`,
    after === undefined ? "+++ /dev/null" : `+++ b/${path}`,
    ...hunks.flatMap((changes) => hunk(old, fresh, changes)),
  ].join("\n")}\n`;
}

/** What `--stat` prints about everything that differs. */
export function summaryOf(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string[] {
  const paths = [...new Set([...before.keys(), ...after.keys()])]
    .filter((path) => before.get(path) !== after.get(path))
    .sort();
  const width = Math.max(...paths.map(({ length }) => length));
  let [added, removed] = [0, 0];
  const files = paths.map((path) => {
    const changes = changesBetween(linesOf(before.get(path)), linesOf(after.get(path)));
    const plus = changes.reduce((sum, { after: { from, to } }) => sum + to - from, 0);
    const minus = changes.reduce((sum, { before: { from, to } }) => sum + to - from, 0);
    added += plus;
    removed += minus;
    const signs = `${"+".repeat(plus)}${"-".repeat(minus)}`.slice(0, MAX_SIGNS);
    return ` ${path.padEnd(width)} | ${plus + minus} ${signs}`;
  });
  const count = (number: number, what: string, sign: string): string[] =>
    number === 0 ? [] : [`${number} ${what}${number === 1 ? "" : "s"}(${sign})`];
  return paths.length === 0
    ? []
    : [
        ...files,
        ` ${[
          `${paths.length} ${paths.length === 1 ? "file" : "files"} changed`,
          ...count(added, "insertion", "+"),
          ...count(removed, "deletion", "-"),
        ].join(", ")}`,
      ];
}
