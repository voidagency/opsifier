import type { Translate } from "../i18n/I18nProvider";
import { en as refusals } from "../i18n/refusals";
import type { Vars } from "../i18n/translate";
import { statusOf } from "../lib/login";

/** What happens on the phone, or what a phone can do about it, before the panel's own refusals. */
const KNOWN = [
  "unreachable",
  "timeout",
  "forbidden",
  "host_admin_required",
  "github_token_missing",
  "not_found",
  "redirect_refused",
  "not_json",
] as const;
type KnownCode = (typeof KNOWN)[number];

/** What the panel refused, in the web app's words. Null for a refusal nobody has words for yet. */
function refusal(code: string, params: Vars | undefined, t: Translate): string | null {
  // One with several reasons names its own in `problem`: each has a sentence.
  const known = [`${code}_${params?.problem}`, code].find((key) => Object.hasOwn(refusals, key));
  if (known === undefined) {
    return null;
  }
  const said = t(`refusals.${known as keyof typeof refusals}`, params);
  // An older panel may leave out what the sentence names: its own message is then the better one.
  return said.includes("{{") ? null : said;
}

/** What to tell a person about a failed call, in their language when the app knows the case. */
export function describeError(error: unknown, t: Translate): string {
  if (statusOf(error) === 401) {
    return t("errors.session");
  }
  const { code, message, params } = (error ?? {}) as { code?: unknown; message?: unknown; params?: Vars };
  if (typeof code === "string") {
    if ((KNOWN as readonly string[]).includes(code)) {
      return t(`errors.${code as KnownCode}`);
    }
    const said = refusal(code, params, t);
    if (said !== null) {
      return said;
    }
  }
  if (statusOf(error) === 403) {
    return t("errors.forbidden");
  }
  if (statusOf(error) === 404) {
    return t("errors.not_found");
  }
  return typeof message === "string" && message !== "" ? message : t("common.unknownError");
}
