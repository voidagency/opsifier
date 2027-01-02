import type { FoundMailHost } from "@opsifier/contract";
import { useTranslation } from "react-i18next";

/** What a service that sends for real is said to do, by why its mail is not held. */
const WORDS = {
  address: ["leaving.address", "leaving.addressElsewhere"],
  not_answered: ["leaving.server", "leaving.serverElsewhere"],
  not_in_force: ["leaving.notYet", "leaving.notYetElsewhere"],
} as const;

export type Leaves = keyof typeof WORDS;
export const isLeaving = (one: FoundMailHost): one is FoundMailHost & { reason: Leaves } =>
  one.reason !== null && one.reason in WORDS;

/** Who sends its mail to which server, and why that is not held when there is nothing to add for it. */
export function SentTo({ found, reason }: { found: FoundMailHost; reason: Leaves }) {
  const { t } = useTranslation("mailbox");
  const { host, service, variable } = found;
  const [words, elsewhere] = WORDS[reason];
  return (
    <span className="[overflow-wrap:anywhere]">
      {t(variable === "" ? elsewhere : words, { service, host, variable })}
    </span>
  );
}
