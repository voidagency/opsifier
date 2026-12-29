import { parseEnvText } from "@opsifier/contract";

/** What a name may be made of, as the panel checks it. */
const NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

export const isEnvName = (name: string): boolean => NAME.test(name);

/** One variable to a line: a value can't hold a line break. */
export const isEnvValue = (value: string): boolean => !/[\r\n]/.test(value);

/** Written so that it is read back as it is: quoted when spaces or quotes at its ends would be lost. */
function written(name: string, value: string): string {
  const bare = `${name}=${value}`;
  return parseEnvText(bare)[0]?.value === value && value === value.trim() ? bare : `${name}="${value}"`;
}

/** Which line sets a variable: the last one that does, which is the one that counts. */
function lineOf(lines: readonly string[], name: string): number {
  return lines.findLastIndex((line) => parseEnvText(line)[0]?.key === name);
}

/**
 * The same text with one variable set: its line changes where it is, or a new one goes at the end.
 * Everything else, comments included, stays as it was written.
 */
export function setEnv(text: string, name: string, value: string): string {
  const lines = text.split(/\r?\n/);
  const at = lineOf(lines, name);
  if (at !== -1) {
    return lines.with(at, written(name, value)).join("\n");
  }
  const kept = text.trimEnd();
  return `${kept === "" ? "" : `${kept}\n`}${written(name, value)}\n`;
}

/** The same text without a variable, however many lines set it. */
export function removeEnv(text: string, name: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => parseEnvText(line)[0]?.key !== name)
    .join("\n");
}
