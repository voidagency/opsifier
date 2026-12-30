import { useQuery } from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { Lamp } from "../../ui";
import { waitingApprovalsQuery } from "./api";
import { askerOf, wordsOf } from "./words";

/** On every page while a program waits for this person's answer, and on none of those that show it. */
export function ApprovalNotice() {
  const { t } = useTranslation("approvals");
  const isShown = useRouterState({
    select: ({ location }) => !/^\/approvals(\/|$)/.test(location.pathname),
  });
  const { data } = useQuery(waitingApprovalsQuery);
  const waiting = data?.approvals.filter(({ canAnswer }) => canAnswer) ?? [];
  const [first] = waiting;
  const what = first?.calls[0]?.what;
  if (!isShown || first === undefined || what === undefined) {
    return null;
  }
  return (
    <div role="status" className="flex items-center gap-2.5 border-b px-4 py-2.5 md:px-6 lg:px-8">
      <Lamp state="progress" size="md" decorative />
      <p className="min-w-0 flex-1">
        <span className="font-medium">{t("notice", { count: waiting.length })}</span>{" "}
        {waiting.length === 1 && (
          <span className="break-words text-muted">
            {t("noticeOne", { who: askerOf(t, first), what: wordsOf(t, what).title })}
          </span>
        )}
      </p>
      {waiting.length === 1 ? (
        <Link
          to="/approvals/$approval"
          params={{ approval: first.id }}
          className="shrink-0 underline underline-offset-2"
        >
          {t("noticeOpen")}
        </Link>
      ) : (
        <Link to="/approvals" className="shrink-0 underline underline-offset-2">
          {t("noticeOpen")}
        </Link>
      )}
    </div>
  );
}
