import type { HeldMessageDetail } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearch } from "@tanstack/react-router";
import { ArrowLeft, Download } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { isApiError } from "../../lib/api";
import { formatBytes, formatDateTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import { EmptyState, ErrorState, FormBanner, Segmented, Skeleton } from "../../ui";
import { useServiceParams } from "../services/api";
import { fileOf, messageQuery } from "./api";
import { MessageFrame } from "./MessageFrame";
import { hiddenFrom, peopleOf, personOf } from "./people";
import type { MailSearch } from "./search";

type View = "page" | "text" | "headers";

const LINK = "underline decoration-off underline-offset-4 hover:decoration-current";

function Back() {
  const { t } = useTranslation("mailbox");
  const { project, service } = useServiceParams();
  const { message: _, ...asked } = useSearch({ strict: false }) as MailSearch;
  return (
    <Link
      to="/projects/$project/mailbox/$service/"
      params={{ project, service }}
      search={asked}
      className="inline-flex items-center gap-1.5 justify-self-start text-sm text-muted hover:text-ink"
    >
      <ArrowLeft aria-hidden="true" className="size-4" />
      {t("message.back")}
    </Link>
  );
}

/** Who it is from and for. What a message doesn't say is left out. */
function Facts({ message }: { message: HeldMessageDetail }) {
  const { t, i18n } = useTranslation("mailbox");
  const { from, sender, to, cc, replyTo, recipients, receivedAt } = message;
  const facts: ReadonlyArray<[string, string]> = [
    ["from", from === null ? sender : personOf(from)],
    ["to", peopleOf(to)],
    ["cc", peopleOf(cc)],
    ["hidden", hiddenFrom(recipients, [to, cc]).join(", ")],
    ["replyTo", peopleOf(replyTo)],
    ["came", formatDateTime(receivedAt, i18n.language)],
  ];
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
      {facts
        .filter(([, value]) => value !== "")
        .map(([name, value]) => (
          <div key={name} className="contents">
            <dt className="text-muted">{t(`message.facts.${name}`)}</dt>
            <dd className="[overflow-wrap:anywhere]">{value}</dd>
          </div>
        ))}
    </dl>
  );
}

const Plain = ({ children }: { children: ReactNode }) => (
  <pre className="max-h-[65vh] overflow-auto rounded-sm border px-3 py-2.5 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
    {children}
  </pre>
);

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-2 text-sm">
      <h3 className="eyebrow">{title}</h3>
      <ul className="grid gap-1.5">{children}</ul>
    </section>
  );
}

function Opened({ message }: { message: HeldMessageDetail }) {
  const { t } = useTranslation("mailbox");
  const { project, service } = useServiceParams();
  const { id, html, text, headers, links, attachments, cut } = message;
  const [chosen, setChosen] = useState<View>(html === null ? "text" : "page");
  const subject = message.subject === "" ? t("messages.noSubject") : message.subject;
  const views: readonly View[] = [
    ...(html === null ? [] : (["page"] as const)),
    ...(text === null && html !== null ? [] : (["text"] as const)),
    "headers",
  ];
  return (
    <article className="grid grid-cols-[minmax(0,1fr)] gap-5">
      <header className="grid gap-3">
        <h2 className="text-lg font-medium [overflow-wrap:anywhere]">{subject}</h2>
        <Facts message={message} />
      </header>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Segmented
            label={t("message.view")}
            value={chosen}
            onChange={setChosen}
            options={views.map((view) => ({ value: view, label: t(`message.views.${view}`) }))}
          />
          <a
            href={fileOf.message(project, service, id)}
            download
            className="inline-flex h-8 items-center gap-1.5 rounded-sm border border-off px-3 text-sm hover:bg-wash"
          >
            <Download aria-hidden="true" className="size-4" />
            {t("message.save")}
          </a>
        </div>
        {cut && <FormBanner tone="info">{t("message.cut")}</FormBanner>}
        {chosen === "page" && html !== null ? (
          <>
            <MessageFrame html={html} subject={subject} />
            <p className="text-xs text-muted">{t("message.frameHint")}</p>
          </>
        ) : chosen === "headers" ? (
          <Plain>{headers.map(({ name, value }) => `${name}: ${value}`).join("\n")}</Plain>
        ) : text === null || text.trim() === "" ? (
          <p className="text-sm text-muted">{t("message.nothing")}</p>
        ) : (
          <Plain>{text}</Plain>
        )}
      </div>
      {links.length > 0 && (
        <Part title={t("message.links")}>
          {links.map((link) => (
            <li key={link} className="[overflow-wrap:anywhere]">
              <a href={link} target="_blank" rel="noopener noreferrer" className={LINK}>
                {link}
              </a>
            </li>
          ))}
        </Part>
      )}
      {attachments.length > 0 && (
        <Part title={t("message.attachments")}>
          {attachments.map(({ index, name, sizeBytes }) => (
            <li key={index} className="[overflow-wrap:anywhere]">
              <a href={fileOf.attachment(project, service, id, index)} download className={LINK}>
                {name}
              </a>{" "}
              <span className="text-muted tabular-nums">{formatBytes(sizeBytes)}</span>
            </li>
          ))}
        </Part>
      )}
    </article>
  );
}

export function MessagePage({ id }: { id: string }) {
  const { t } = useTranslation("mailbox");
  const { project, service } = useServiceParams();
  const { data, error, isPending, refetch } = useQuery(messageQuery(project, service, id));
  return (
    <div className="grid max-w-[900px] grid-cols-[minmax(0,1fr)] gap-4">
      <Back />
      {isPending ? (
        <Skeleton className="h-40" />
      ) : data !== undefined ? (
        <Opened message={data} />
      ) : isApiError(error) && error.status === 404 ? (
        <EmptyState
          illustration="not-found"
          title={t("message.gone.title")}
          description={t("message.gone.description")}
        />
      ) : (
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      )}
    </div>
  );
}
