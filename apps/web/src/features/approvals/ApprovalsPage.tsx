import type { Approval } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { formatRelativeTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import { EmptyState, ErrorState, Lamp, PageHeader, Skeleton } from "../../ui";
import { NodeTag } from "../nodes/NodeTag";
import { approvalsQuery } from "./api";
import { askerOf, stateOfApproval, wordsOf } from "./words";

function Row({ approval }: { approval: Approval }) {
  const { t, i18n } = useTranslation("approvals");
  const { id, calls, status, askedAt, answeredBy } = approval;
  const [first, ...others] = calls;
  if (first === undefined) {
    return null;
  }
  return (
    <li className="border-b last:border-b-0">
      <Link
        to="/approvals/$approval"
        params={{ approval: id }}
        className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 px-1 py-2.5 hover:bg-wash"
      >
        <Lamp state={stateOfApproval(approval)} label={t(`status.${status}`)} />
        <span className="min-w-0">
          <span className="block break-words">
            {wordsOf(t, first.what).title}
            {others.length > 0 && (
              <span className="text-muted"> {t("andOthers", { count: others.length })}</span>
            )}{" "}
            <NodeTag node={first.what.server} />
          </span>
          <span className="block text-sm text-muted">
            {t(`status.${status}`)}
            {answeredBy !== null && ` (${answeredBy})`}
            {" · "}
            {t("asked", { who: askerOf(t, approval), when: formatRelativeTime(askedAt, i18n.language) })}
          </span>
        </span>
        <span aria-hidden="true" className="text-muted">
          ›
        </span>
      </Link>
    </li>
  );
}

/** What programs asked a person for, whatever came of it. */
export function ApprovalsPage() {
  const { t } = useTranslation(["approvals", "common"]);
  const { data, isPending, isError, error, refetch } = useQuery(approvalsQuery);
  return (
    <>
      <PageHeader title={t("approvals:title")} description={t("approvals:description")} />
      <div className="px-4 py-6 md:px-6 lg:px-8">
        {isPending ? (
          <Skeleton className="h-24 max-w-[1000px]" />
        ) : isError ? (
          <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
        ) : data.approvals.length === 0 ? (
          <EmptyState
            illustration="no-activity"
            title={t("approvals:empty.title")}
            description={t("approvals:empty.description")}
          />
        ) : (
          <ul className="max-w-[1000px] border-y">
            {data.approvals.map((approval) => (
              <Row key={approval.id} approval={approval} />
            ))}
          </ul>
        )}
      </div>
    </>
  );
}
