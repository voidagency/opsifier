export type Language = "en" | "fr";
export const languages: readonly Language[] = ["en", "fr"];

/** A text that changes with a count: "1 service", "2 services". */
export interface Plural {
  one: string;
  other: string;
}

export type MessageTree = { [key: string]: string | Plural | MessageTree };

/** The same tree with any wording: what every other language must provide, key for key. */
export type Shape<T> = { [K in keyof T]: T[K] extends string ? string : Shape<T[K]> };

type IsPlural<T> = T extends Plural ? (keyof T extends "one" | "other" ? true : false) : false;

/** `overview.title` for each text of the tree, a plural pair counting as one text. */
export type MessageKey<T> = {
  [K in keyof T & string]: T[K] extends string
    ? K
    : IsPlural<T[K]> extends true
      ? K
      : `${K}.${MessageKey<T[K]>}`;
}[keyof T & string];

export type Vars = Record<string, string | number>;

const isPlural = (node: unknown): node is Plural =>
  typeof node === "object" &&
  node !== null &&
  typeof (node as Plural).one === "string" &&
  typeof (node as Plural).other === "string";

/** French says « 0 service » and « 1 service », English "0 services" and "1 service". */
export function pluralForm(language: Language, count: number): keyof Plural {
  if (language === "fr") {
    return Math.abs(count) < 2 ? "one" : "other";
  }
  return count === 1 ? "one" : "other";
}

/**
 * The text at `key`, with each `{{name}}` filled in, and `{{name, number}}` as a number that reads well:
 * 65,536. A missing key shows as itself, to be noticed.
 */
export function translate(tree: MessageTree, language: Language, key: string, vars: Vars = {}): string {
  let node: unknown = tree;
  for (const part of key.split(".")) {
    node = typeof node === "object" && node !== null ? (node as Record<string, unknown>)[part] : undefined;
  }
  let text: string;
  if (typeof node === "string") {
    text = node;
  } else if (isPlural(node)) {
    const count = typeof vars.count === "number" ? vars.count : Number(vars.count ?? 0);
    text = node[pluralForm(language, count)];
  } else {
    return key;
  }
  return text.replace(/\{\{(\w+)(, number)?\}\}/g, (placeholder, name: string, number?: string) => {
    const value = vars[name];
    if (value === undefined) {
      return placeholder;
    }
    return number === undefined ? String(value) : value.toLocaleString(language);
  });
}

/** The phone's language when the app speaks it, English otherwise. */
export function pickLanguage(preferred: readonly (string | null | undefined)[]): Language {
  for (const tag of preferred) {
    const code = tag?.toLowerCase().split(/[-_]/)[0];
    if (code !== undefined && (languages as readonly string[]).includes(code)) {
      return code as Language;
    }
  }
  return "en";
}
