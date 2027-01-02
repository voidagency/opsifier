import type { HeldMessage, ServiceDetail } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isApiError } from "../../lib/api";
import { formatBytes, formatDateTime, formatRelativeTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Input,
  Skeleton,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  toast,
} from "../../ui";
import { serviceQuery, useServiceParams } from "../services/api";
import { NotesSection } from "../services/NotesSection";
import { LISTED, mailboxApi, mailboxKey, messagesQuery } from "./api";
import { Leaving } from "./Leaving";
import { MessagePage } from "./MessagePage";
import { peopleOf, personOf } from "./people";
import type { MailSearch } from "./search";
import { isOut } from "./taking";

const PAGE = "px-4 py-6 md:px-6 lg:px-8";
const SEARCH_DELAY_MS = 250;

/** What came, or the message that was opened from the list. */
export function MessagesTab() {
  const { message } = useSearch({ strict: false }) as MailSearch;
  const { project, service } = useServiceParams();
  const { data: detail } = useQuery(serviceQuery(project, service));
  return message === undefined ? (
    <>
      <div className={PAGE}>
        <MessageList detail={detail} />
      </div>
      {detail !== undefined && <NotesSection detail={detail} />}
    </>
  ) : (
    <div className={PAGE}>
      <MessagePage key={message} id={message} />
    </div>
  );
}

function MessageRow({ message, search }: { message: HeldMessage; search: string | undefined }) {
  const { t, i18n } = useTranslation("mailbox");
  const { project, service } = useServiceParams();
  const { id, subject, from, to, receivedAt, sizeBytes } = message;
  const came = formatRelativeTime(receivedAt, i18n.language);
  const sender = from === null ? "" : personOf(from);
  return (
    <TR>
      <TD className="py-2">
        <Link
          to="/projects/$project/mailbox/$service/"
          params={{ project, service }}
          search={{ ...(search === undefined ? {} : { search }), message: id }}
          className="text-sm font-medium [overflow-wrap:anywhere] hover:underline"
        >
          {subject === "" ? t("messages.noSubject") : subject}
        </Link>
        <span className="block text-xs [overflow-wrap:anywhere] text-muted">
          {t("messages.for", { people: peopleOf(to) })}
        </span>
        <span className="block text-xs text-muted sm:hidden">{came}</span>
      </TD>
      <TD className="[overflow-wrap:anywhere] text-sm max-md:hidden">{sender}</TD>
      <TD numeric className="whitespace-nowrap max-sm:hidden">
        {formatBytes(sizeBytes)}
      </TD>
      <TD className="whitespace-nowrap max-sm:hidden">
        <span title={formatDateTime(receivedAt, i18n.language)}>{came}</span>
      </TD>
    </TR>
  );
}

/** Searches as someone types, once they pause, and keeps what they searched in the address. */
function useTypedSearch(search: string | undefined) {
  const navigate = useNavigate();
  const [typed, setTyped] = useState(search ?? "");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const type = (next: string, delay = SEARCH_DELAY_MS) => {
    setTyped(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const wanted = next.trim();
      void navigate({
        to: ".",
        search: (wanted === "" ? {} : { search: wanted }) as MailSearch,
        replace: true,
      });
    }, delay);
  };
  return { typed, type };
}

function Clear({ total }: { total: number }) {
  const { t } = useTranslation("mailbox");
  const { project, service } = useServiceParams();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const clear = async () => {
    const { removed } = await mailboxApi.clear(project, service);
    await queryClient.invalidateQueries({ queryKey: mailboxKey(project, service) });
    toast.success(t("clear.done", { count: removed }));
  };
  return (
    <>
      <Button onClick={() => setOpen(true)}>{t("clear.action")}</Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={t("clear.title")}
        description={t("clear.description", { count: total })}
        confirmLabel={t("clear.confirm")}
        onConfirm={clear}
      />
    </>
  );
}

function MessageList({ detail }: { detail: ServiceDetail | undefined }) {
  const { t } = useTranslation("mailbox");
  const { project, service } = useServiceParams();
  const { search } = useSearch({ strict: false }) as MailSearch;
  const { typed, type } = useTypedSearch(search);
  const { data, error, isPending, refetch } = useQuery({
    ...messagesQuery(project, service, search ?? ""),
    placeholderData: (previous) => previous,
  });

  if (data === undefined && isApiError(error) && error.status === 403) {
    return (
      <EmptyState
        illustration="not-found"
        title={t("messages.closed.title")}
        description={t("messages.closed.description")}
      />
    );
  }
  return (
    <div className="grid max-w-[1100px] grid-cols-[minmax(0,1fr)] gap-5">
      <Leaving />
      {data === undefined ? (
        isPending ? (
          <Skeleton className="h-40" />
        ) : (
          <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
        )
      ) : data.total === 0 && isOut(detail) ? null : data.total === 0 ? (
        <EmptyState
          illustration="no-services"
          title={t("messages.empty.title")}
          description={t("messages.empty.description")}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <Input
              type="search"
              value={typed}
              onChange={(event) => type(event.currentTarget.value)}
              aria-label={t("messages.search")}
              placeholder={t("messages.search")}
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              className="min-w-0 flex-1 basis-56 sm:max-w-96"
            />
            <span aria-live="polite" className="text-sm text-muted tabular-nums">
              {search === undefined
                ? t("messages.count", { count: data.total })
                : t("messages.foundOf", { found: data.matching, count: data.total })}
            </span>
            <span className="ml-auto">
              <Clear total={data.total} />
            </span>
          </div>
          {data.messages.length === 0 ? (
            <div className="grid justify-items-start gap-3 border-t py-6">
              <p className="text-muted">{t("messages.none", { search: search ?? "" })}</p>
              <Button onClick={() => type("", 0)}>{t("messages.showAll")}</Button>
            </div>
          ) : (
            <Table>
              <THead>
                <TR>
                  <TH>{t("messages.subject")}</TH>
                  <TH className="max-md:hidden">{t("messages.from")}</TH>
                  <TH numeric className="max-sm:hidden">
                    {t("messages.size")}
                  </TH>
                  <TH className="max-sm:hidden">{t("messages.came")}</TH>
                </TR>
              </THead>
              <TBody>
                {data.messages.map((message) => (
                  <MessageRow key={message.id} message={message} search={search} />
                ))}
              </TBody>
            </Table>
          )}
          {data.matching > LISTED && (
            <p className="text-sm text-muted">{t("messages.latest", { max: LISTED })}</p>
          )}
        </>
      )}
    </div>
  );
}
