import { MAILBOX_PORT, MAX_MAILBOX_HOSTS, type MailboxState, mailboxHost } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { type FormEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import {
  Button,
  ErrorState,
  Field,
  FormBanner,
  Input,
  MonoValue,
  SectionIntro,
  Skeleton,
  toast,
} from "../../ui";
import { useActionFollower } from "../services/ActionFollower";
import { serviceKey, serviceQuery, useServiceParams } from "../services/api";
import { awayReason } from "../services/serviceState";
import { mailboxApi, mailboxQuery } from "./api";
import { SentTo } from "./SentTo";
import { ToRestart } from "./ToRestart";

/** The mail servers it answers for, as they are being changed. Saving has it start again with them. */
function Servers({ state }: { state: MailboxState }) {
  const { t } = useTranslation(["mailbox", "services", "nodes", "common"]);
  const { project, service } = useServiceParams();
  const queryClient = useQueryClient();
  const follow = useActionFollower();
  const { data: detail } = useQuery(serviceQuery(project, service));
  const [draft, setDraft] = useState<readonly string[] | null>(null);
  const [typed, setTyped] = useState("");
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [failure, setFailure] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const hosts = draft ?? state.hosts;
  const isFull = hosts.length >= MAX_MAILBOX_HOSTS;
  const missing = state.found.filter(({ host, reason }) => reason !== "address" && !hosts.includes(host));
  const byAddress = state.found.filter(({ reason }) => reason === "address");
  const busyReason =
    detail === undefined
      ? undefined
      : (awayReason(detail, t) ?? (detail.activeAction === null ? undefined : t("services:toolbar.busy")));

  const add = (host: string) => setDraft([...hosts, host]);
  const addTyped = (event: FormEvent) => {
    event.preventDefault();
    const read = mailboxHost.safeParse(typed);
    if (!read.success) {
      setProblem(t("servers.invalid"));
    } else if (hosts.includes(read.data)) {
      setProblem(t("servers.there"));
    } else {
      add(read.data);
      setTyped("");
      setProblem(undefined);
    }
  };

  const save = async () => {
    setPending(true);
    setFailure(null);
    try {
      const action = await mailboxApi.answerFor(project, service, [...hosts]);
      setDraft(null);
      follow(action.id, {
        success: () => toast.success(t("servers.applied")),
        failure: (ended) => toast.error(t("servers.notApplied"), ended.error ?? undefined),
      });
    } catch (error) {
      setFailure(errorMessage(error, t));
    }
    await queryClient.invalidateQueries({ queryKey: serviceKey(project, service) });
    setPending(false);
  };

  return (
    <section className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <SectionIntro
        pictogram="mailbox"
        title={t("servers.title")}
        description={t("servers.description", { project })}
      />
      {failure !== null && <FormBanner>{failure}</FormBanner>}
      {hosts.length === 0 ? (
        <p className="text-sm text-muted">{t("servers.none")}</p>
      ) : (
        <ul className="border-t">
          {hosts.map((host) => (
            <li key={host} className="flex items-center justify-between gap-3 border-b py-1.5">
              <span className="min-w-0 font-mono text-sm [overflow-wrap:anywhere]">{host}</span>
              <Button
                size="icon"
                variant="ghost"
                aria-label={t("servers.remove", { host })}
                tooltip={t("servers.remove", { host })}
                onClick={() => setDraft(hosts.filter((other) => other !== host))}
              >
                <X aria-hidden="true" className="size-4" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      {missing.length > 0 && (
        <FormBanner tone="warning" title={t("servers.missing")}>
          <ul className="grid gap-1.5">
            {missing.map((one) => (
              <li
                key={`${one.service} ${one.variable} ${one.host}`}
                className="flex flex-wrap items-center gap-x-3 gap-y-1"
              >
                <SentTo found={one} reason="not_answered" />
                <Button
                  size="sm"
                  disabledReason={isFull ? t("servers.full", { max: MAX_MAILBOX_HOSTS }) : undefined}
                  aria-label={t("servers.addThis", { host: one.host })}
                  onClick={() => add(one.host)}
                >
                  {t("servers.add")}
                </Button>
              </li>
            ))}
          </ul>
        </FormBanner>
      )}
      {byAddress.length > 0 && (
        <FormBanner tone="warning" title={t("servers.byAddress")}>
          <ul className="grid gap-0.5">
            {byAddress.map((one) => (
              <li key={`${one.service} ${one.variable} ${one.host}`}>
                <SentTo found={one} reason="address" />
              </li>
            ))}
          </ul>
          <p>{t("servers.byAddressHint", { address: state.address, port: MAILBOX_PORT })}</p>
        </FormBanner>
      )}
      <form onSubmit={addTyped} className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <Field label={t("servers.name")} hint={t("servers.nameHint")} error={problem}>
            <Input
              mono
              value={typed}
              onChange={(event) => setTyped(event.currentTarget.value)}
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              placeholder="smtp.example.com"
            />
          </Field>
        </div>
        <Button
          type="submit"
          className="sm:mt-6"
          icon={<Plus aria-hidden="true" className="size-4" />}
          disabledReason={isFull ? t("servers.full", { max: MAX_MAILBOX_HOSTS }) : undefined}
        >
          {t("servers.add")}
        </Button>
      </form>
      {draft !== null && (
        <div className="flex flex-wrap items-center gap-3 border-t pt-4">
          <Button variant="primary" pending={pending} disabledReason={busyReason} onClick={save}>
            {t("servers.save")}
          </Button>
          <Button variant="ghost" onClick={() => setDraft(null)}>
            {t("common:actions.cancel")}
          </Button>
          <span className="text-sm text-muted">{t("servers.saveHint")}</span>
        </div>
      )}
    </section>
  );
}

/** What to tell a service that has no mail server of its own. */
function ByHand({ state }: { state: MailboxState }) {
  const { t } = useTranslation("mailbox");
  return (
    <section className="grid gap-3">
      <SectionIntro pictogram="network" title={t("byHand.title")} description={t("byHand.description")} />
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
        <dt className="text-muted">{t("byHand.server")}</dt>
        <dd>
          <MonoValue value={state.address} copy copyLabel={t("byHand.copyServer")} />
        </dd>
        <dt className="text-muted">{t("byHand.port")}</dt>
        <dd className="tabular-nums">
          {t("byHand.ports", {
            port: MAILBOX_PORT,
            others: state.ports.filter((port) => port !== MAILBOX_PORT).join(", "),
          })}
        </dd>
        <dt className="text-muted">{t("byHand.encryption")}</dt>
        <dd>{t("byHand.noEncryption")}</dd>
        <dt className="text-muted">{t("byHand.signIn")}</dt>
        <dd>{t("byHand.anySignIn")}</dd>
      </dl>
    </section>
  );
}

export function ServersTab() {
  const { t } = useTranslation("mailbox");
  const { project, service } = useServiceParams();
  const { data, error, isPending, refetch } = useQuery(mailboxQuery(project, service));
  return (
    <div className="grid max-w-[900px] grid-cols-[minmax(0,1fr)] gap-10 px-4 py-6 md:px-6 lg:px-8">
      {isPending ? (
        <Skeleton className="h-40" />
      ) : data === undefined ? (
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      ) : (
        <>
          <ToRestart late={data.toRestart} />
          <Servers state={data} />
          <ByHand state={data} />
          <section className="grid gap-2 text-sm">
            <h2 className="text-md font-medium">{t("limits.title")}</h2>
            <ul className="grid max-w-[75ch] list-disc gap-1 pl-5 text-muted">
              {(["web", "stopped", "before", "node", "kept"] as const).map((limit) => (
                <li key={limit}>{t(`limits.${limit}`)}</li>
              ))}
            </ul>
          </section>
        </>
      )}
    </div>
  );
}
