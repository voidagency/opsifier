/** `Labels of the contact form`, `2026-12-31` → `labels-of-the-contact-form-2026-12-31.csv` */
export const fileNameFor = (words: readonly string[], ending = "csv"): string =>
  `${words
    .join(" ")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")}.${ending}`;

/** Gives the browser a file to keep, made on this page. */
export function downloadText(
  name: string,
  text: string,
  type: "text/csv" | "text/html" | "text/markdown",
): void {
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** The mark at the start tells spreadsheets the file is UTF-8. */
export const downloadCsv = (name: string, text: string): void =>
  downloadText(name, `\uFEFF${text}`, "text/csv");
