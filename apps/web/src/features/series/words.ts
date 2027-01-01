import type { PageWords, SeriesLanguage, SeriesRowState, SeriesState } from "@opsifier/contract";
import { useTranslation } from "react-i18next";
import type { VisualState } from "../../ui";

export const seriesLamps: Record<SeriesState, VisualState> = {
  waiting: "progress",
  running: "progress",
  passed: "running",
  failed: "failed",
  stopped: "stopped",
  interrupted: "unknown",
};

export const rowLamps: Record<SeriesRowState, VisualState> = {
  waiting: "stopped",
  running: "progress",
  passed: "running",
  failed: "failed",
  skipped: "stopped",
  undone: "unknown",
  stopped: "stopped",
};

/** These say their detail in the sentence itself. */
const SAID_WITH_DETAIL: ReadonlySet<string> = new Set(["timeout", "slow-load", "wide-page"]);

/** The language of the page, and what the browser found wrong with a page, as the Tests tab says it. */
export function useSeriesWords(): { language: SeriesLanguage; page: PageWords } {
  const { t, i18n } = useTranslation("service-tests");
  return {
    language: i18n.language.startsWith("fr") ? "fr" : "en",
    page: ({ code, detail, status, url, count }) =>
      [
        `${t(`problems.${code}`, { detail: detail ?? "", status: status ?? "" })}${
          count > 1 ? ` ${t("problems.times", { count })}` : ""
        }`,
        ...(detail === null || SAID_WITH_DETAIL.has(code) ? [] : [detail]),
        ...(url === null ? [] : [url]),
      ].join(" · "),
  };
}
