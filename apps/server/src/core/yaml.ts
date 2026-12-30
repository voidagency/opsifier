import { Document, stringify, visit } from "yaml";

const OPTIONS = { aliasDuplicateObjects: false, compat: "yaml-1.1" } as const;

/**
 * YAML for programs written in Go, such as Traefik and Docker Compose. Where this library sees text, their
 * reader takes a bare `2026-12-24` for a date and `0777` for a number, and Traefik refuses its whole directory
 * over one date where it expects text. What could be read as something else goes between quotes.
 */
export const toYaml = (value: object): string => stringify(value, OPTIONS);

/** What starts a program for Go's template engine. */
const TEMPLATE = "{{";

/**
 * The same for a file its reader takes for a Go template before it takes it for YAML, as Traefik does each of
 * its own. A text that holds two opening braces would be run as a program, which can read the environment of
 * whoever runs it, and one that makes no sense has the whole file refused. So the second brace is written as
 * an escape, which says the same in YAML and nothing to that engine.
 */
export function toYamlWithoutTemplates(value: object): string {
  const document = new Document(value, OPTIONS);
  // Only double quotes know escapes.
  visit(document, {
    Scalar(_, scalar) {
      if (typeof scalar.value === "string" && scalar.value.includes(TEMPLATE)) {
        scalar.type = "QUOTE_DOUBLE";
      }
    },
  });
  return document.toString().replaceAll(TEMPLATE, "{\\x7b");
}
