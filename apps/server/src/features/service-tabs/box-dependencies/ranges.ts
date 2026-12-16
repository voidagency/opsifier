/**
 * The version ranges of a `package.json`, read as npm, pnpm and Yarn read them: `^1.2`, `1.x`,
 * `>=20 <23 || 24.1 - 25`.
 */

interface Version {
  numbers: readonly number[];
  /** The parts of `beta.1` in `2.0.0-beta.1`. None for a release. */
  pre: readonly string[];
}

type Bound = readonly [comparison: "<" | "<=" | ">" | ">=", version: Version];

const LENGTH = 3;

/** A version that can be short of numbers, or have an `x` in place of one. */
const PARTIAL =
  /^[v=]*(\d{1,9}|[xX*])(?:\.(\d{1,9}|[xX*])(?:\.(\d{1,9}|[xX*])(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?)?)?$/;
const OPERATOR = /^(<=|>=|<|>|=|~>?|\^)?(.*)$/;
const HYPHEN = /^(\S+)\s+-\s+(\S+)$/;

/** The lowest there can be of a version: every other pre-release of it comes after. */
const FIRST_PRE_RELEASE = ["0"];

interface Partial {
  /** The numbers it has before its first `x`. */
  given: readonly number[];
  pre: readonly string[];
}

function partialIn(text: string): Partial | null {
  const [, ...parts] = PARTIAL.exec(text) ?? [];
  if (parts.length === 0) {
    return null;
  }
  const numbers = parts.slice(0, LENGTH).map((part) => (/^\d/.test(part ?? "") ? Number(part) : null));
  const open = numbers.indexOf(null);
  const given = (open === -1 ? numbers : numbers.slice(0, open)) as number[];
  return { given, pre: given.length === LENGTH ? (parts[LENGTH]?.split(".") ?? []) : [] };
}

const padded = (numbers: readonly number[]): number[] =>
  Array.from({ length: LENGTH }, (_, index) => numbers[index] ?? 0);

const lowest = ({ given, pre }: Partial): Version => ({ numbers: padded(given), pre });

/** The first version past all those that start with these numbers. */
const past = (given: readonly number[], pre: readonly string[] = FIRST_PRE_RELEASE): Version => ({
  numbers: padded(given.map((number, index) => (index === given.length - 1 ? number + 1 : number))),
  pre,
});

/** What one comparison allows, such as `^1.2` or `>=20`. Null when it can't be read. */
function boundsIn(text: string): Bound[] | null {
  const [, operator = "", rest = ""] = OPERATOR.exec(text) ?? [];
  const partial = partialIn(rest);
  if (partial === null) {
    return null;
  }
  const { given } = partial;
  const whole = given.length === LENGTH;
  const version = lowest(partial);
  if (given.length === 0) {
    return operator === "<" || operator === ">" ? null : [];
  }
  switch (operator) {
    case ">":
      return [whole ? [">", version] : [">=", past(given, [])]];
    case ">=":
      return [[">=", version]];
    case "<":
      return [["<", whole ? version : { ...version, pre: FIRST_PRE_RELEASE }]];
    case "<=":
      return [whole ? ["<=", version] : ["<", past(given)]];
    case "^": {
      // Its first number that isn't zero is the one that must not change.
      const leading = given.findIndex((number) => number !== 0);
      const kept = leading === -1 ? given : given.slice(0, leading + 1);
      return [
        [">=", version],
        ["<", past(kept)],
      ];
    }
    case "~":
    case "~>":
      return [
        [">=", version],
        ["<", past(given.slice(0, 2))],
      ];
    default:
      return [[">=", version], whole ? ["<=", version] : ["<", past(given)]];
  }
}

/** Everything one side of a `||` asks for at once. */
function alternativeIn(text: string): Bound[] | null {
  const [, from, to] = HYPHEN.exec(text) ?? [];
  const parts =
    from !== undefined && to !== undefined
      ? [`>=${from}`, `<=${to}`]
      : text
          .replace(/([<>=~^])\s+/g, "$1")
          .split(/\s+/)
          .filter((part) => part !== "");
  const bounds = parts.map(boundsIn);
  return bounds.includes(null) ? null : (bounds as Bound[][]).flat();
}

const isNumber = (part: string): boolean => /^\d+$/.test(part);

/** Orders two parts of a pre-release. A number comes before a word, and none at all before either. */
function comparePart(a: string | undefined, b: string | undefined): number {
  if (a === b) {
    return 0;
  }
  if (a === undefined || b === undefined) {
    return a === undefined ? -1 : 1;
  }
  if (isNumber(a) && isNumber(b)) {
    return Number(a) - Number(b);
  }
  return isNumber(a) || (!isNumber(b) && a < b) ? -1 : 1;
}

/** Orders two pre-releases of one version, which the release itself comes after. */
function comparePre(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) {
    return b.length - a.length;
  }
  const at = Array.from({ length: Math.max(a.length, b.length) }, (_, index) =>
    comparePart(a[index], b[index]),
  );
  return at.find((order) => order !== 0) ?? 0;
}

function compare(a: Version, b: Version): number {
  const at = a.numbers.findIndex((number, index) => number !== b.numbers[index]);
  return at === -1 ? comparePre(a.pre, b.pre) : (a.numbers[at] ?? 0) - (b.numbers[at] ?? 0);
}

function meets(version: Version, [comparison, bound]: Bound): boolean {
  const order = compare(version, bound);
  return (
    (order < 0 && comparison.startsWith("<")) ||
    (order > 0 && comparison.startsWith(">")) ||
    (order === 0 && comparison.endsWith("="))
  );
}

/** Whether a range allows a version. Null when either is written in a way this can't read. */
export function allows(range: string, version: string): boolean | null {
  const partial = partialIn(version.trim());
  const alternatives = range.split("||").map((text) => alternativeIn(text.trim()));
  if (partial === null || partial.given.length < LENGTH || alternatives.includes(null)) {
    return null;
  }
  const candidate = lowest(partial);
  return (alternatives as Bound[][]).some(
    (bounds) =>
      bounds.every((bound) => meets(candidate, bound)) &&
      // A pre-release is only for those who name one of the same version.
      (candidate.pre.length === 0 ||
        bounds.some(
          ([, { numbers, pre }]) =>
            pre.length > 0 && numbers.every((number, index) => number === candidate.numbers[index]),
        )),
  );
}
