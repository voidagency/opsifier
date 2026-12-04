import type { Translate } from "../i18n/I18nProvider";
import { statusOf } from "../lib/login";

const KNOWN = ["unreachable", "timeout", "forbidden", "not_found", "redirect_refused", "not_json"] as const;
type KnownCode = (typeof KNOWN)[number];

/** What to tell a person about a failed call, in their language when the app knows the case. */
export function describeError(error: unknown, t: Translate): string {
  if (statusOf(error) === 401) {
    return t("errors.session");
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && (KNOWN as readonly string[]).includes(code)) {
    return t(`errors.${code as KnownCode}`);
  }
  if (statusOf(error) === 403) {
    return t("errors.forbidden");
  }
  if (statusOf(error) === 404) {
    return t("errors.not_found");
  }
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === "string" && message !== "" ? message : t("common.unknownError");
}
