import { z } from "zod";
import { isValidGitRef } from "./service-tabs/source";

/**
 * What an image follows in its repository, and what the images built from it are called. Everything here is
 * worked out from names alone, so that a form shows exactly what the panel would do.
 */

/** `{version}` stands for numbers separated by dots, and each of the others for one number. */
const NUMBER_WORDS: ReadonlySet<string> = new Set(["version", "major", "minor", "patch"]);
/** What a name can use besides the words of its pattern: the commit's first characters, and the whole ref. */
const GIVEN_WORDS: ReadonlySet<string> = new Set(["commit", "ref"]);
export const SHORT_COMMIT_CHARS = 12;

const MAX_PATTERN_CHARS = 200;
const MAX_PATTERN_WORDS = 6;
const MAX_TAG_CHARS = 128;

type Part = { text: string } | { word: string };

const isNumber = (part: Part | undefined): boolean =>
  part !== undefined && "word" in part && NUMBER_WORDS.has(part.word);

/** The parts of a pattern or of a name. Null when its braces make no sense. */
function readParts(value: string): Part[] | null {
  const parts: Part[] = [];
  let rest = value;
  while (rest !== "") {
    const [text = ""] = /^[^{}]*/.exec(rest) ?? [];
    if (text !== "") {
      parts.push({ text });
      rest = rest.slice(text.length);
      continue;
    }
    const [whole, word] = /^\{([a-z][a-z0-9_]{0,23})\}/.exec(rest) ?? [];
    if (whole === undefined || word === undefined) {
      return null;
    }
    parts.push({ word });
    rest = rest.slice(whole.length);
  }
  return parts;
}

const wordsOf = (parts: readonly Part[]): string[] =>
  parts.flatMap((part) => ("word" in part ? [part.word] : []));

const BRACES = "Write a word in braces with lowercase letters, such as {version} or {name}";

function patternProblem(pattern: string): string | null {
  if (pattern.includes("*")) {
    return "Write {version} for numbers, or a word such as {name} for anything else, in place of *";
  }
  const parts = readParts(pattern);
  if (parts === null) {
    return BRACES;
  }
  const words = wordsOf(parts);
  if (words.length > MAX_PATTERN_WORDS) {
    return `Use at most ${MAX_PATTERN_WORDS} words in braces`;
  }
  if (new Set(words).size !== words.length) {
    return "Use each word once";
  }
  if (words.some((word) => GIVEN_WORDS.has(word))) {
    return "{commit} and {ref} are for the names of the image";
  }
  const unclear = parts.some((part, index) => {
    const next = parts[index + 1];
    return next !== undefined && "word" in part && "word" in next && isNumber(part) === isNumber(next);
  });
  if (unclear) {
    return "Put something between these two words";
  }
  // With a harmless letter for each word, what is left has to be a name Git could have.
  const sample = parts.map((part) => ("word" in part ? "0" : part.text)).join("");
  return isValidGitRef(sample) ? null : "Use the characters of a branch or tag name";
}

/** Which branches or Git tags a rule takes: a name, or a pattern such as `v{version}` or `lot-{name}`. */
export const imageRefPattern = z
  .string()
  .trim()
  .min(1, "Required")
  .max(MAX_PATTERN_CHARS, "This is too long")
  .superRefine((value, context) => {
    const message = patternProblem(value);
    if (message !== null) {
      context.addIssue({ code: "custom", message });
    }
  });

const DOCKER_TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
export const isImageTag = (value: string): boolean => DOCKER_TAG.test(value);

/** The name of an image inside its repository: what follows the colon. */
export const imageTagName = z
  .string()
  .trim()
  .min(1, "Required")
  .max(MAX_TAG_CHARS, "This is too long")
  .regex(DOCKER_TAG, "Use letters, digits, dots, dashes and underscores");

/** A name to give, which can use the words of the rule's pattern, `{commit}` and `{ref}`. */
export const imageTagTemplate = z
  .string()
  .trim()
  .min(1, "Required")
  .max(MAX_PATTERN_CHARS, "This is too long")
  .superRefine((value, context) => {
    const parts = readParts(value);
    if (parts === null) {
      context.addIssue({ code: "custom", message: BRACES });
      return;
    }
    const sample = parts.map((part) => ("word" in part ? "0" : part.text)).join("");
    if (!isImageTag(sample)) {
      context.addIssue({
        code: "custom",
        message: "Use letters, digits, dots, dashes and underscores",
      });
    }
  });

/** What a name uses that its pattern doesn't have. */
export function unknownTemplateWords(pattern: string, template: string): string[] {
  const known = new Set(wordsOf(readParts(pattern) ?? []));
  return wordsOf(readParts(template) ?? []).filter((word) => !known.has(word) && !GIVEN_WORDS.has(word));
}

const isDigit = (char: string | undefined): boolean => char !== undefined && char >= "0" && char <= "9";

/** Where the commit of a name ends from here. No pattern has one: this reads names back. */
function commitEnd(name: string, from: number): number | null {
  const [found] = /^[0-9a-f]+/.exec(name.slice(from)) ?? [];
  return found?.length === SHORT_COMMIT_CHARS ? from + SHORT_COMMIT_CHARS : null;
}

/** Where a number can end from here: all of its digits, never a part of them. */
function numberEnd(word: string, name: string, from: number, previous: Part | undefined): number | null {
  if (previous !== undefined && "word" in previous && isDigit(name[from - 1])) {
    return null;
  }
  const [found] = (word === "version" ? /^\d+(?:\.\d+)*/ : /^\d+/).exec(name.slice(from)) ?? [];
  return found === undefined ? null : from + found.length;
}

/** What each word of the pattern stands for in this name. Null when the pattern doesn't take it. */
export function matchRefPattern(pattern: string, name: string): Record<string, string> | null {
  const parts = readParts(pattern);
  if (parts === null) {
    return null;
  }
  const values: Record<string, string> = {};
  /** The places already known to lead nowhere, so that no name can make this take long. */
  const dead = new Set<number>();
  const ends = (at: number, from: number): Iterable<number> => {
    const part = parts[at] as Part;
    if ("text" in part) {
      return name.startsWith(part.text, from) ? [from + part.text.length] : [];
    }
    if (NUMBER_WORDS.has(part.word) || part.word === "commit") {
      const end =
        part.word === "commit" ? commitEnd(name, from) : numberEnd(part.word, name, from, parts[at - 1]);
      return end === null ? [] : [end];
    }
    // The shortest first: whatever follows the word decides where it stops.
    return Array.from({ length: name.length - from }, (_, index) => from + index + 1);
  };
  const leads = (at: number, from: number): boolean => {
    const part = parts[at];
    if (part === undefined) {
      return from === name.length;
    }
    const place = at * (name.length + 1) + from;
    if (dead.has(place)) {
      return false;
    }
    for (const end of ends(at, from)) {
      if (leads(at + 1, end)) {
        if ("word" in part) {
          values[part.word] = name.slice(from, end);
        }
        return true;
      }
    }
    dead.add(place);
    return false;
  };
  return leads(0, 0) ? values : null;
}

export const imageRefKind = z.enum(["branch", "tag"]);
export type ImageRefKind = z.infer<typeof imageRefKind>;

/** A branch or a tag of the repository, and the commit it leads to. */
export const repositoryRef = z.object({
  kind: imageRefKind,
  name: z.string(),
  commit: z.string(),
});
export type RepositoryRef = z.infer<typeof repositoryRef>;

/** What naming needs of a rule. */
export interface NamingRule {
  on: ImageRefKind;
  pattern: string;
  tags: readonly string[];
}

export interface PlannedName {
  name: string;
  /**
   * False for a version: it says exactly which code it holds, so it is given once and never again. True for a
   * name that goes from one image to the next, as a branch's or `latest`.
   */
  moves: boolean;
}

export interface RefPlan {
  /** The place of the rule that takes the ref, from 0. */
  rule: number;
  names: PlannedName[];
  /** The names of the rule that come out empty or too long for this ref. */
  unusable: string[];
}

/**
 * Whether the name goes from one image to the next. What comes from a branch does, unless it holds the
 * commit. What comes from a Git tag doesn't as soon as it tells two of the rule's Git tags apart, or holds
 * the version: `{major}.{minor}` out of `v{major}.{minor}.{patch}` is shared, and moves.
 */
export function nameMoves(rule: Pick<NamingRule, "on" | "pattern">, template: string): boolean {
  const used = new Set(wordsOf(readParts(template) ?? []));
  if (used.has("commit")) {
    return false;
  }
  if (rule.on === "branch") {
    return true;
  }
  if (used.has("ref") || used.has("version")) {
    return false;
  }
  const words = wordsOf(readParts(rule.pattern) ?? []);
  return words.length === 0 || !words.every((word) => used.has(word));
}

/** The name a template gives, with a dash for whatever a name can't hold. Null when nothing usable is left. */
function renderName(template: string, values: Readonly<Record<string, string>>): string | null {
  const name = (readParts(template) ?? [])
    .map((part) => ("word" in part ? (values[part.word] ?? "") : part.text))
    .join("")
    .replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/^[.-]+/, "");
  return isImageTag(name) ? name : null;
}

/** What the rules make of a ref. The first that takes it is the one, and null means none does. */
export function planRef(rules: readonly NamingRule[], ref: RepositoryRef): RefPlan | null {
  for (const [index, rule] of rules.entries()) {
    const words = rule.on === ref.kind ? matchRefPattern(rule.pattern, ref.name) : null;
    if (words === null) {
      continue;
    }
    const values = { ...words, ref: ref.name, commit: ref.commit.slice(0, SHORT_COMMIT_CHARS) };
    const names = new Map<string, boolean>();
    const unusable: string[] = [];
    for (const template of rule.tags) {
      const name = renderName(template, values);
      if (name === null) {
        unusable.push(template);
      } else {
        // Asked for twice, it is the version that counts.
        names.set(name, (names.get(name) ?? true) && nameMoves(rule, template));
      }
    }
    return {
      rule: index,
      names: [...names].map(([name, moves]) => ({ name, moves })),
      unusable,
    };
  }
  return null;
}

/** Whether a name somebody typed is one the rules give to a version, which nobody may give by hand twice. */
export function looksLikeVersion(rules: readonly NamingRule[], name: string): boolean {
  return rules.some((rule) =>
    rule.tags.some((template) => {
      if (nameMoves(rule, template)) {
        return false;
      }
      const parts = readParts(template) ?? [];
      const holdsAnything = parts.every(
        (part) => "word" in part && !isNumber(part) && part.word !== "commit",
      );
      // A name made of nothing but words that stand for anything would take every name there is.
      return holdsAnything ? /^v?\d+(?:\.\d+)+$/.test(name) : matchRefPattern(template, name) !== null;
    }),
  );
}

const inOrder = new Intl.Collator("en", { numeric: true });

/** The highest numbers first, for tags: a repository gives no dates. Branches go by name. */
export function sortRefs<T extends Pick<RepositoryRef, "kind" | "name">>(refs: readonly T[]): T[] {
  return [...refs].sort((one, other) =>
    one.kind === other.kind
      ? one.kind === "tag"
        ? inOrder.compare(other.name, one.name)
        : inOrder.compare(one.name, other.name)
      : one.kind === "branch"
        ? -1
        : 1,
  );
}

export const plannedRef = repositoryRef.extend({
  names: z.array(z.object({ name: z.string(), moves: z.boolean() })),
  /** The names of the rule that come out empty or too long for this ref. */
  unusable: z.array(z.string()),
});
export type PlannedRef = z.infer<typeof plannedRef>;

/** What rules would make of a repository, before anything is saved or built. */
export const rulesPreview = z.object({
  /** In the order of the rules. */
  rules: z.array(
    z.object({
      /** How many branches or tags of the repository it takes. */
      takes: z.number().int(),
      /** Some of them, the highest numbers first. */
      latest: z.array(plannedRef),
    }),
  ),
  /** What no rule takes. */
  left: z.object({
    branches: z.number().int(),
    tags: z.number().int(),
    /** Some of them. */
    examples: z.array(repositoryRef),
  }),
  /** A version two Git tags would both be called: the second of them would be refused. */
  clashes: z.array(z.object({ name: z.string(), refs: z.array(z.string()) })),
});
export type RulesPreview = z.infer<typeof rulesPreview>;

const PREVIEW_EXAMPLES = 5;
const MAX_CLASHES = 20;

export function previewRules(rules: readonly NamingRule[], refs: readonly RepositoryRef[]): RulesPreview {
  const preview: RulesPreview = {
    rules: rules.map(() => ({ takes: 0, latest: [] })),
    left: { branches: 0, tags: 0, examples: [] },
    clashes: [],
  };
  const versions = new Map<string, RepositoryRef[]>();
  for (const ref of sortRefs(refs)) {
    const plan = planRef(rules, ref);
    const taken = plan === null ? undefined : preview.rules[plan.rule];
    if (plan === null || taken === undefined) {
      preview.left[ref.kind === "branch" ? "branches" : "tags"] += 1;
      if (preview.left.examples.filter(({ kind }) => kind === ref.kind).length < PREVIEW_EXAMPLES) {
        preview.left.examples.push(ref);
      }
      continue;
    }
    taken.takes += 1;
    if (taken.latest.length < PREVIEW_EXAMPLES) {
      taken.latest.push({ ...ref, names: plan.names, unusable: plan.unusable });
    }
    for (const { name, moves } of plan.names) {
      if (!moves) {
        versions.set(name, [...(versions.get(name) ?? []), ref]);
      }
    }
  }
  preview.clashes = [...versions]
    .filter(([, same]) => new Set(same.map(({ commit }) => commit)).size > 1)
    .slice(0, MAX_CLASHES)
    .map(([name, same]) => ({ name, refs: same.map((ref) => ref.name) }));
  return preview;
}
