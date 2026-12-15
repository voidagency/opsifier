import type { ProjectExpiry } from "@opsifier/contract";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../lib/format";
import { Badge, Tooltip } from "../../ui";
import { formatUntil, SOON_MS } from "./api";

/** Says when an ephemeral project goes. Nothing at all for a project that stays. */
export function ExpiryBadge({ expiry, className }: { expiry: ProjectExpiry | null; className?: string }) {
  const { t, i18n } = useTranslation("project-expiry");
  if (expiry === null) {
    return null;
  }
  const date = formatDateTime(expiry.expiresAt, i18n.language);
  if (expiry.removing) {
    return (
      <Tooltip content={expiry.blocked ?? t("badge.removingHint", { date })}>
        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the keyboard has to reach the explanation */}
        <span tabIndex={0} className={className}>
          <Badge tone="bad">{t(expiry.blocked === null ? "badge.removing" : "badge.blocked")}</Badge>
        </span>
      </Tooltip>
    );
  }
  const soon = Date.parse(expiry.expiresAt) - Date.now() <= SOON_MS;
  return (
    <Tooltip content={t(expiry.deleteVolumes ? "badge.hintWithVolumes" : "badge.hint", { date })}>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the keyboard has to reach the explanation */}
      <span tabIndex={0} className={className}>
        <Badge tone={soon ? "busy" : "neutral"}>
          {t("badge.expires", { when: formatUntil(expiry.expiresAt, i18n.language) })}
        </Badge>
      </span>
    </Tooltip>
  );
}
