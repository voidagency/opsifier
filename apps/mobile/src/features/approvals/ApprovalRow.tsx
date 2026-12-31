import type { Approval } from "@opsifier/contract";
import { useRouter } from "expo-router";
import { useI18n } from "../../i18n/I18nProvider";
import { formatRelative } from "../../lib/format";
import { useServer } from "../../state/ServerContext";
import { Row, Section, StatusDot } from "../../ui/components";
import { Rows } from "../../ui/kit/Rows";
import { routes } from "../../ui/navigation";
import { useWaitingApprovals } from "./waiting";
import { approvalTone, askerOf, titleOf } from "./words";

/** One request of a list: what it asks for, where it is at, and who asked. */
export function ApprovalRow({ approval }: { approval: Approval }) {
  const { t, language } = useI18n();
  const { server } = useServer();
  const router = useRouter();
  const { id, status, askedAt, answeredBy, calls } = approval;
  return (
    <Row
      title={titleOf(t, approval)}
      subtitle={[
        [
          t(`approvals.status.${status}`),
          answeredBy === null ? null : `(${answeredBy})`,
          calls[0]?.what.server,
        ]
          .filter((part) => part != null)
          .join(" "),
        t("approvals.asked", { who: askerOf(t, approval), when: formatRelative(askedAt, language) }),
      ].join("\n")}
      left={<StatusDot tone={approvalTone(approval)} />}
      onPress={() => router.push(routes.approval(server.id, id))}
    />
  );
}

/** On the home tab for as long as a program waits for this person's answer. */
export function ApprovalNotice() {
  const { t } = useI18n();
  const waiting = useWaitingApprovals();
  if (waiting.length === 0) {
    return null;
  }
  return (
    <Section title={t("approvals.title")}>
      <Rows items={waiting} keyOf={({ id }) => id}>
        {(approval) => <ApprovalRow approval={approval} />}
      </Rows>
    </Section>
  );
}
