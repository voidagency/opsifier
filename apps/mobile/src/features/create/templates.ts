import { type TemplateCategory, type TemplateDocument, templateCategories } from "@opsifier/contract";

const plain = (text: string): string =>
  text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();

/** The templates that hold every word, in both languages, under their categories. */
export function byCategory(
  templates: readonly TemplateDocument[],
  words: string,
): { category: TemplateCategory; templates: TemplateDocument[] }[] {
  const wanted = plain(words).split(/\s+/).filter(Boolean);
  const kept = templates.filter((template) => {
    const text = plain(
      [template.name, template.summary.en, template.summary.fr, ...(template.tags ?? [])].join(" "),
    );
    return wanted.every((word) => text.includes(word));
  });
  return templateCategories
    .map((category) => ({
      category,
      templates: kept.filter((template) => template.category === category),
    }))
    .filter((group) => group.templates.length > 0);
}

/** The template's own name for a service, or the next one free in the project. */
export function freeName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) {
    return name;
  }
  for (let number = 2; number < 1_000; number++) {
    if (!taken.has(`${name}-${number}`)) {
      return `${name}-${number}`;
    }
  }
  return name;
}
