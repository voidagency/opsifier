/** Docker reads `--mount` as one line of CSV: each field quoted, a comma in a path can't start another. */
const csvField = (field: string): string => `"${field.replaceAll('"', '""')}"`;

// biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters to refuse
const CONTROL = /[\u0000-\u001f\u007f]/;

export interface BindMount {
  /** Absolute, as the Docker daemon sees it. */
  source: string;
  target: string;
  readOnly?: boolean;
}

/**
 * The option that gives a folder of the server to a container started with the Docker CLI. A line break
 * would not survive the CSV reader, which turns `\r\n` into `\n`: no such path is given.
 */
export function bindMountOption({ source, target, readOnly }: BindMount): string {
  if (CONTROL.test(source) || CONTROL.test(target)) {
    throw new Error("A folder given to a container has a control character in its path.");
  }
  return `--mount=${[
    "type=bind",
    `source=${source}`,
    `target=${target}`,
    ...(readOnly === true ? ["readonly"] : []),
  ]
    .map(csvField)
    .join(",")}`;
}
