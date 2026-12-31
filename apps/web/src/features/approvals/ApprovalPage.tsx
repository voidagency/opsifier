import type { Approval, ApprovalCall, EarlierRefusal } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { isApiError } from "../../lib/api";
import { formatRelativeTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  Button,
  buttonClass,
  EmptyState,
  ErrorState,
  Field,
  FormBanner,
  Input,
  MonoValue,
  PageHeader,
  Skeleton,
} from "../../ui";
import { useCurrentUser } from "../auth/session";
import { approvalQuery, approvalsApi, keepAnswer, waitingApprovalsQuery } from "./api";
import { askerOf, failureOf, groupsOf } from "./words";

/** Beyond these, the addresses are folded: a server can have dozens. */
const ADDRESSES_SHOWN = 5;
const COMMENT_LENGTH = 300;

function Addresses({ addresses }: { addresses: readonly string[] }) {
  const { t } = useTranslation("approvals");
  if (addresses.length === 0) {
    return null;
  }
  const list = (shown: readonly string[]) => (
    <ul aria-label={t("addresses")} className="grid gap-0.5">
      {shown.map((address) => (
        <li key={address}>
          <MonoValue value={address} className="text-sm break-all" />
        </li>
      ))}
    </ul>
  );
  const others = addresses.slice(ADDRESSES_SHOWN);
  return (
    <div className="grid gap-1">
      {list(addresses.slice(0, ADDRESSES_SHOWN))}
      {others.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted">
            {t("otherAddresses", { count: others.length })}
          </summary>
          <div className="pt-1">{list(others)}</div>
        </details>
      )}
    </div>
  );
}

/** How far a request got that failed on the way: which of its changes were made, and which were not. */
function HowFar({ call }: { call: ApprovalCall }) {
  const { t } = useTranslation(["approvals", "common"]);
  const failure = failureOf(t, call);
  return failure === null ? (
    <p className="text-sm text-muted">{t(call.outcome === null ? "approvals:notMade" : "approvals:made")}</p>
  ) : (
    <FormBanner>{failure}</FormBanner>
  );
}

function Changes({ approval: { calls, status } }: { approval: Approval }) {
  const { t } = useTranslation("approvals");
  return (
    <div className="grid gap-3">
      {groupsOf(t, calls).map(({ key, effect, warnings, places }) => (
        <div key={key} className="rounded-sm border">
          <ul className="divide-y">
            {places.map(({ key: place, where, addresses, changes }) => (
              <li key={place} className="grid grid-cols-[minmax(0,1fr)] gap-2 p-4">
                {changes.map(({ key: change, title, call }) => (
                  <div key={change} className="grid gap-1.5">
                    <h2 className="text-base font-medium break-words">{title}</h2>
                    {status === "failed" && <HowFar call={call} />}
                  </div>
                ))}
                {where !== null && <p className="text-sm text-muted">{t("onServer", { server: where })}</p>}
                <Addresses addresses={addresses} />
              </li>
            ))}
          </ul>
          <div className="grid gap-2 border-t bg-wash px-4 py-3">
            {warnings.map((warning) => (
              <FormBanner key={warning} tone="warning">
                {warning}
              </FormBanner>
            ))}
            <p>{effect}</p>
          </div>
        </div>
      ))}
      <details className="min-w-0 text-sm">
        <summary className="cursor-pointer text-muted">{t("exact", { count: calls.length })}</summary>
        <pre className="mt-2 overflow-x-auto rounded-sm bg-wash p-3 font-mono text-xs">
          {calls
            .map(({ method, path, body }) =>
              [`${method} ${path}`, ...(body === null ? [] : [JSON.stringify(body, null, 2)])].join("\n"),
            )
            .join("\n\n")}
        </pre>
      </details>
    </div>
  );
}

/** Somebody said no to the same thing already: whoever reads it now should not learn it afterwards. */
function RefusedBefore({ refusal: { by, at, comment } }: { refusal: EarlierRefusal }) {
  const { t, i18n } = useTranslation("approvals");
  return (
    <FormBanner
      tone="warning"
      title={t("refusedBefore", { email: by, when: formatRelativeTime(at, i18n.language) })}
    >
      {comment === null ? null : <p className="whitespace-pre-wrap">{comment}</p>}
    </FormBanner>
  );
}

/** What became of it, once nothing is left to decide. */
function Ending({ approval }: { approval: Approval }) {
  const { t } = useTranslation("approvals");
  const me = useCurrentUser()?.email;
  const { status, answeredBy, comment } = approval;
  if (status === "waiting") {
    return <FormBanner tone="info">{t("notYours")}</FormBanner>;
  }
  const by = answeredBy ?? "";
  if (status === "done" || status === "failed") {
    const isDone = status === "done";
    return (
      <FormBanner tone={isDone ? "success" : "error"} title={t(isDone ? "ended.done" : "ended.failed")}>
        {by === me ? t("ended.byYou") : t("ended.bySomebody", { email: by })}
      </FormBanner>
    );
  }
  return (
    <FormBanner tone="info" title={t(`ended.${status}`, { email: by })}>
      {status === "running" ? null : t("ended.nothing")}
      {comment !== null && <p className="mt-1 whitespace-pre-wrap text-ink">{comment}</p>}
    </FormBanner>
  );
}

/** Where to see what was changed, and the next request when there is one. */
function Onward({ approval }: { approval: Approval }) {
  const { t } = useTranslation("approvals");
  const { data } = useQuery(waitingApprovalsQuery);
  const next = data?.approvals.find(({ id, canAnswer }) => canAnswer && id !== approval.id);
  const what = approval.calls[0]?.what;
  const isExemption = what?.action.startsWith("exemption_") === true;
  return (
    <div className="grid gap-2 sm:flex sm:flex-wrap">
      {next !== undefined && (
        <Link to="/approvals/$approval" params={{ approval: next.id }} className={buttonClass("primary")}>
          {t("next")}
        </Link>
      )}
      {approval.status === "done" && isExemption && (
        <Link
          to="/settings/server/purpose"
          search={{ server: what.server ?? "main" }}
          className={buttonClass()}
        >
          {t("seeExemptions")}
        </Link>
      )}
      <Link to="/approvals" className={buttonClass("ghost")}>
        {t("seeAll")}
      </Link>
    </div>
  );
}

function Answer({ approval, onAnswered }: { approval: Approval; onAnswered: () => void }) {
  const { t } = useTranslation(["approvals", "common"]);
  const queryClient = useQueryClient();
  const [isRefusing, setRefusing] = useState(false);
  const [comment, setComment] = useState("");
  const [pending, setPending] = useState<"approve" | "refuse" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // Only what was read can be approved. One that changes under the eyes of who reads it is read again first.
  const [read, setRead] = useState(approval.revision);
  const isChanged = read !== approval.revision;

  const answer = async (verb: "approve" | "refuse") => {
    setPending(verb);
    setProblem(null);
    try {
      const { approve, refuse } = approvalsApi;
      const answered = await (verb === "approve"
        ? approve(approval.id, read)
        : refuse(approval.id, comment.trim()));
      onAnswered();
      await keepAnswer(queryClient, answered);
    } catch (error) {
      setProblem(errorMessage(error, t));
      // Somebody else may have answered, or its time may be up: the page then says so, where the buttons were.
      onAnswered();
      await queryClient.invalidateQueries({ queryKey: approvalQuery(approval.id).queryKey });
    } finally {
      setPending(null);
    }
  };

  return (
    <div className="grid gap-3">
      {isChanged && <FormBanner tone="warning">{t("common:apiErrors.approval_changed")}</FormBanner>}
      {/* Once it changed, why it could not be approved no longer matters. Why it could not be refused does. */}
      {problem !== null && (isRefusing || !isChanged) && <FormBanner>{problem}</FormBanner>}
      {isRefusing ? (
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void answer("refuse");
          }}
        >
          <Field label={t("approvals:comment")} hint={t("approvals:commentHint")}>
            <Input
              value={comment}
              onChange={(event) => setComment(event.currentTarget.value)}
              maxLength={COMMENT_LENGTH}
              autoFocus
            />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="primary" pending={pending === "refuse"}>
              {t("approvals:refuseIt")}
            </Button>
            <Button type="button" variant="ghost" onClick={() => setRefusing(false)}>
              {t("common:actions.cancel")}
            </Button>
          </div>
        </form>
      ) : (
        <div className="grid gap-2 sm:flex">
          {isChanged ? (
            <Button
              size="lg"
              onClick={() => {
                setRead(approval.revision);
                setProblem(null);
              }}
            >
              {t("approvals:readAgain")}
            </Button>
          ) : (
            <Button
              variant="primary"
              size="lg"
              pending={pending === "approve"}
              onClick={() => void answer("approve")}
            >
              {t("approvals:approve")}
            </Button>
          )}
          <Button
            size="lg"
            disabled={pending !== null}
            onClick={() => {
              setRefusing(true);
              setProblem(null);
            }}
          >
            {t("approvals:refuse")}
          </Button>
        </div>
      )}
    </div>
  );
}

function Request({ approval }: { approval: Approval }) {
  const { t, i18n } = useTranslation("approvals");
  const me = useCurrentUser()?.email;
  const { apiKey, askedBy, askedAt, expiresAt, address, reason, status, canAnswer, refusedBefore } = approval;
  const when = (date: string) => formatRelativeTime(date, i18n.language);
  // On a phone the buttons are far below the top of the page: what came of them shows where they were.
  const [isAnsweredHere, setAnsweredHere] = useState(false);
  return (
    <div className="grid max-w-[640px] grid-cols-[minmax(0,1fr)] gap-5">
      {!canAnswer && !isAnsweredHere && <Ending approval={approval} />}
      {canAnswer && refusedBefore !== null && <RefusedBefore refusal={refusedBefore} />}
      <Changes approval={approval} />
      <div className="grid gap-1.5">
        <h2 className="eyebrow">{t("reason")}</h2>
        <blockquote className="border-l-2 pl-3 break-words whitespace-pre-wrap">{reason}</blockquote>
        <p className="text-sm text-muted">
          {t(address === null ? "asked" : "askedFrom", {
            who: askerOf(t, approval),
            when: when(askedAt),
            address,
          })}
          {status === "waiting" && ` ${t("ends", { when: when(expiresAt) })}`}
        </p>
      </div>
      {canAnswer ? (
        <>
          <Answer approval={approval} onAnswered={() => setAnsweredHere(true)} />
          <p className="text-sm text-muted">
            {t(apiKey === null ? "unexpectedPerson" : "unexpected")}{" "}
            {apiKey !== null && askedBy === me && (
              <Link to="/settings/user/api-keys" className="underline underline-offset-2 hover:text-ink">
                {t("seeKeys")}
              </Link>
            )}
          </p>
        </>
      ) : (
        <>
          {isAnsweredHere && <Ending approval={approval} />}
          <Onward approval={approval} />
        </>
      )}
    </div>
  );
}

/**
 * Where a person answers what a program asked for. It opens from a link the command line prints, on a
 * phone as often as not: what would change comes first, in the panel's own words. The program's reason is
 * shown as a quote, and as text only.
 */
export function ApprovalPage() {
  const { t } = useTranslation(["approvals", "common"]);
  const { approval: id } = useParams({ strict: false }) as { approval: string };
  const { data, isError, error, refetch } = useQuery(approvalQuery(id));
  const me = useCurrentUser()?.email;

  let content: ReactNode = <Skeleton className="h-48 max-w-[640px]" />;
  if (data !== undefined) {
    content = <Request key={data.id} approval={data} />;
  } else if (isError) {
    content =
      isApiError(error) && error.status === 404 ? (
        <EmptyState
          illustration="no-activity"
          title={t("approvals:gone.title")}
          description={t("approvals:gone.description")}
        />
      ) : (
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      );
  }
  const isAsking = data?.canAnswer === true;
  const asks = data?.apiKey === null ? "personAsks" : data?.askedBy === me ? "yourKeyAsks" : "keyAsks";
  return (
    <>
      <PageHeader
        title={t(isAsking ? "approvals:question" : "approvals:oneTitle")}
        description={isAsking ? t(`approvals:${asks}`, { key: data.apiKey, email: data.askedBy }) : undefined}
      />
      <div className="px-4 py-6 md:px-6 lg:px-8">{content}</div>
    </>
  );
}
