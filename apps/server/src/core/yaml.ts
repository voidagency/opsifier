import { stringify } from "yaml";

/**
 * YAML for programs written in Go, such as Traefik and Docker Compose. Where this library sees text, their
 * reader takes a bare `2026-12-24` for a date and `0777` for a number, and Traefik refuses its whole directory
 * over one date where it expects text. What could be read as something else goes between quotes.
 */
export const toYaml = (value: object): string =>
  stringify(value, { aliasDuplicateObjects: false, compat: "yaml-1.1" });
