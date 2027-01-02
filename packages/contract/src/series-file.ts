import {
  isMap,
  isPair,
  isScalar,
  LineCounter,
  type Pair,
  parseDocument,
  Scalar,
  stringify,
  visit,
} from "yaml";
import { type SeriesDetail, type SeriesRecipe, seriesRecipe } from "./series";

/** What the panel takes in one request, and so what a recipe can hold as a whole. */
const MAX_LENGTH = 1024 * 1024;

/** The only ones that are not text. Whatever else is written stays as it is written: `1.10` is a version, not 1.1. */
const NOT_TEXT: ReadonlySet<unknown> = new Set(["minutes", "keepFailed", "enforce", "keepUnaccepted"]);

export interface SeriesFileIssue {
  /** The field it is about, such as `checks.0.in`, or nothing for the text as a whole. */
  path: string;
  message: string;
  /** Where it is in the text, from 1. */
  line: number | null;
}

export interface SeriesFile {
  /** Null when there are issues. */
  recipe: SeriesRecipe | null;
  issues: SeriesFileIssue[];
  /** The line of a field that the panel names when it refuses the recipe, or of the nearest thing around it. */
  lineOf(path: string): number | null;
}

const nameOf = (pair: Pair): unknown => (isScalar(pair.key) ? pair.key.value : null);

const isWithinValues = (path: readonly unknown[]): boolean =>
  path.some((node) => isPair(node) && nameOf(node) === "values");

/** Has the document say what its author wrote, where YAML would make a number, a date or nothing of it. */
function asWritten(document: ReturnType<typeof parseDocument>): void {
  visit(document, {
    Pair(_key, pair, path) {
      const isEmpty = pair.value === null || (isScalar(pair.value) && pair.value.value === null);
      if (!isEmpty) {
        return undefined;
      }
      if (nameOf(pair) !== "content" && !isWithinValues(path)) {
        // A part with nothing under it is one that is not there.
        return visit.REMOVE;
      }
      pair.value = new Scalar("");
      return undefined;
    },
    Scalar(_key, scalar, path) {
      const parent = path.at(-1);
      const isTyped = isPair(parent) && NOT_TEXT.has(nameOf(parent)) && !isWithinValues(path.slice(0, -1));
      if (typeof scalar.value !== "string" && !isTyped) {
        scalar.value = scalar.source ?? String(scalar.value);
      }
    },
  });
}

/** What keeps a text from being read, for the mistakes that people make. */
const UNREADABLE: Partial<Record<string, string>> = {
  DUPLICATE_KEY: "This name is there twice",
  MULTIPLE_DOCS: "Only one recipe at a time",
  TAB_AS_INDENT: "Indent with spaces, not with tabs",
  BAD_INDENT: "This line is not lined up with the others: look at the spaces before it",
  MISSING_CHAR: "Something is not closed here, such as a quote or a bracket",
};

/** What to write where something of another kind is: "expected array, received string" helps nobody. */
const WANTED: Readonly<Record<string, string>> = {
  array: "Write a list: a line each, with a dash first",
  object: "Write its fields: a line each",
  record: "Write its fields: a line each",
  string: "Write only text",
  boolean: "Write true or false",
};

function messageOf(
  issue: Extract<ReturnType<typeof seriesRecipe.safeParse>, { success: false }>["error"]["issues"][number],
): string {
  if (issue.code !== "invalid_type") {
    return issue.message;
  }
  return issue.message.endsWith("received undefined")
    ? "Required"
    : (WANTED[issue.expected] ?? issue.message);
}

/**
 * Reads a recipe written as YAML, or as JSON, which is YAML too. What is wrong with it comes with the line it is on.
 * Nothing in it stands for something else written elsewhere: what is read here is what will run.
 */
export function readSeriesFile(text: string): SeriesFile {
  const nowhere = () => null;
  if (text.length > MAX_LENGTH) {
    return { recipe: null, issues: [{ path: "", message: "This is too long", line: null }], lineOf: nowhere };
  }
  const lines = new LineCounter();
  const document = parseDocument(text, { lineCounter: lines, prettyErrors: false, logLevel: "error" });
  const lineAt = (offset: number | undefined): number | null =>
    offset === undefined ? null : lines.linePos(offset).line;
  const issues: SeriesFileIssue[] = document.errors.map(({ code, message, pos }) => ({
    path: "",
    message: UNREADABLE[code] ?? `This can't be read as YAML: ${message}`,
    line: lineAt(pos[0]),
  }));
  const refuse = (message: string, node: { range?: [number, number, number] | null }) =>
    issues.push({ path: "", message, line: lineAt(node.range?.[0]) });
  visit(document, {
    Alias(_key, alias) {
      refuse("Nothing stands for something else here: write it out in full", alias);
    },
    Map(_key, map) {
      // What stands for a value is a map of a map to YAML, unless it is told that it is text.
      const from = map.range?.[0] ?? 0;
      const [value] = /^\{\{[^{}]*\}\}/.exec(text.slice(from, from + 200)) ?? [];
      if (value !== undefined) {
        refuse(`Put quotes around ${value}`, map);
        return visit.SKIP;
      }
      return undefined;
    },
  });
  if (issues.length > 0) {
    return { recipe: null, issues, lineOf: nowhere };
  }

  // A field with nothing under it is taken out of what is read, and still has a line to be found at.
  const written = parseDocument(text, { logLevel: "error" });
  asWritten(written);
  const lineOf = (path: string): number | null => {
    const parts = path === "" ? [] : path.split(".");
    for (let length = parts.length; length > 0; length -= 1) {
      const last = parts[length - 1] as string;
      const around = document.getIn(
        parts.slice(0, length - 1).map((part) => (/^\d+$/.test(part) ? Number(part) : part)),
        true,
      );
      const key = isMap(around)
        ? around.items.map((pair) => pair.key).find((one) => isScalar(one) && String(one.value) === last)
        : document.getIn(
            parts.slice(0, length).map((part) => (/^\d+$/.test(part) ? Number(part) : part)),
            true,
          );
      const range = (key as { range?: [number, number, number] | null } | undefined)?.range;
      if (range) {
        return lineAt(range[0]);
      }
    }
    return null;
  };

  const { data, error } = seriesRecipe.safeParse(written.toJS({ maxAliasCount: 0 }));
  if (data !== undefined) {
    return { recipe: data, issues: [], lineOf };
  }
  const wrong = new Map<string, string>();
  for (const issue of error.issues) {
    const isUnknown = issue.code === "unrecognized_keys";
    for (const path of isUnknown ? issue.keys.map((key) => [...issue.path, key]) : [issue.path]) {
      const name = path.map(String).join(".");
      const message = isUnknown ? "Nothing in a recipe has this name" : messageOf(issue);
      wrong.set(name, wrong.get(name) ?? message);
    }
  }
  return {
    recipe: null,
    issues: [...wrong].map(([path, message]) => ({ path, message, line: lineOf(path) })),
    lineOf,
  };
}

/** A recipe as text that `readSeriesFile` reads again, with nothing in it that goes without saying. */
export function writeSeriesFile(recipe: SeriesDetail["recipe"]): string {
  const { name, ticket, on, projects, values, prepare, checks, change, keepFailed } = recipe;
  const isEmpty = (part: object) => Object.keys(part).length === 0;
  return stringify(
    {
      name,
      ...(ticket === undefined ? {} : { ticket }),
      ...(on === "copies" ? {} : { on }),
      projects: projects.map((one) => (isEmpty(one.values) ? one.project : one)),
      ...(isEmpty(values) ? {} : { values }),
      ...(prepare.length === 0 ? {} : { prepare }),
      checks,
      ...(change.length === 0 ? {} : { change }),
      ...(keepFailed ? { keepFailed } : {}),
    },
    { lineWidth: 0 },
  );
}
