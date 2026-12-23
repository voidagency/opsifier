import { useTranslation } from "react-i18next";

/** A moment an update refers to, down to the minute and with its time zone. */
export function useDateTime(): (iso: string) => string {
  const { i18n } = useTranslation();
  const format = new Intl.DateTimeFormat(i18n.language, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });
  return (iso) => format.format(new Date(iso));
}
