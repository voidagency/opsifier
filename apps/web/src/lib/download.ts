/** `Labels of the contact form`, `2026-12-31` → `labels-of-the-contact-form-2026-12-31.csv` */
export const fileNameFor = (words: readonly string[]): string =>
  `${words
    .join(" ")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")}.csv`;

/** Gives the browser a file to keep, made on this page. */
export function downloadCsv(name: string, text: string): void {
  // The mark at the start tells spreadsheets the file is UTF-8.
  const url = URL.createObjectURL(new Blob([`\uFEFF${text}`], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
