import { useI18n } from "../../i18n/I18nProvider";
import { useServerQuery } from "../../state/use-server-query";
import { Muted, Section } from "../../ui/components";
import { QueryScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { useScreenFocused } from "../../ui/navigation";
import { ApprovalRow } from "./ApprovalRow";

/** What programs asked a person for, whatever came of it. */
export function ApprovalsPage() {
  const { t } = useI18n();
  const focused = useScreenFocused();
  const approvals = useServerQuery(["approvals", "all"], (api) => api.approvals(), {
    refetchInterval: focused ? 15_000 : false,
  });
  return (
    <QueryScreen query={approvals}>
      {(data) => (
        <>
          <Muted>{t("approvals.description")}</Muted>
          <Section footer={data.approvals.length === 0 ? t("approvals.empty.description") : undefined}>
            <Rows items={data.approvals} keyOf={({ id }) => id} empty={t("approvals.empty.title")}>
              {(approval) => <ApprovalRow approval={approval} />}
            </Rows>
          </Section>
        </>
      )}
    </QueryScreen>
  );
}
