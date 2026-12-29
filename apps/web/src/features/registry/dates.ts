const two = (value: number): string => String(value).padStart(2, "0");

/** The day a moment falls on where the reader is, the way a date field wants it. */
export function dayOf(moment: string | number): string {
  const date = new Date(moment);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/** That day in words, for a column. */
export const formatDay = (moment: string, language: string): string =>
  new Intl.DateTimeFormat(language, { dateStyle: "medium" }).format(new Date(moment));

/** The last second of that day, where the reader is: what is good until a day still works on it. */
export const endOfDay = (day: string): string => new Date(`${day}T23:59:59`).toISOString();
