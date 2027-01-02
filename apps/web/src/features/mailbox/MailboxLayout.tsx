import { useTranslation } from "react-i18next";
import { FormBanner, RetentionSummary } from "../../ui";
import { ReadyMadeLayout } from "../services/ReadyMadeLayout";

export function MailboxLayout() {
  const { t } = useTranslation("mailbox");
  return (
    <ReadyMadeLayout
      words="mailbox"
      destroyed={
        <div className="grid gap-3">
          <RetentionSummary removed={t("destroy.removed")} kept={t("destroy.kept")} />
          <FormBanner tone="warning">{t("destroy.leaves")}</FormBanner>
        </div>
      }
      beforeStop={<FormBanner tone="warning">{t("toolbar.stop.leaves")}</FormBanner>}
    />
  );
}
