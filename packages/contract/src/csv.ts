/** A cell a spreadsheet must not take for a formula: what people and programs write is kept as text. */
function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

/** Rows as a spreadsheet reads them, the names of the columns first. */
export const csvText = (columns: readonly string[], rows: ReadonlyArray<readonly string[]>): string =>
  `${[columns.join(","), ...rows.map((row) => row.map(csvCell).join(","))].join("\r\n")}\r\n`;
