import type { DnsAccount, DnsChange, DnsName, DnsZone } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, Plus } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  ErrorState,
  FormBanner,
  Lamp,
  MonoValue,
  SectionIntro,
  Skeleton,
  Tooltip,
  toast,
} from "../../ui";
import { useFollowedAction } from "../activity/FollowedAction";
import { AccountDialog } from "./AccountDialog";
import { dnsAccountsQuery, dnsApi, dnsChangesQuery, dnsKey, dnsNamesQuery, useDnsRefresh } from "./api";
import { DnsLamp, LeadsTo } from "./DnsLead";
import { PointDialog } from "./PointDialog";

type Pending =
  | { kind: "account"; account: DnsAccount | null }
  | { kind: "remove"; account: DnsAccount }
  /** Null to type one. */
  | { kind: "point"; name: string | null }
  | { kind: "undo"; change: DnsChange };

/** Not here first: they are what there is to do. */
const stateRank: Record<DnsName["state"], number> = { elsewhere: 0, nowhere: 1, unknown: 2, here: 3 };

function ZoneLine({ zone }: { zone: DnsZone }) {
  const { t } = useTranslation("dns");
  const state = zone.inCharge === null ? "unknown" : zone.inCharge ? "running" : "degraded";
  const words = zone.inCharge === null ? "unknown" : zone.inCharge ? "inCharge" : "elsewhere";
  return (
    <li className="grid gap-0.5">
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
        <Lamp state={state} label={t(`zone.${words}`)} />
        <span className="font-mono break-all">{zone.name}</span>
        {zone.inCharge !== true && <span className="text-xs text-muted">{t(`zone.${words}`)}</span>}
      </span>
      {zone.inCharge === false && (
        <span className="pl-4 text-xs text-muted">
          {zone.otherNameServers.length > 0 &&
            `${t("zone.servers", { servers: zone.otherNameServers.join(", ") })} `}
          {t("zone.expected", { servers: zone.nameServers.join(", ") })}
        </span>
      )}
    </li>
  );
}

function AccountRow({
  account,
  busy,
  onEdit,
  onCheck,
  onRemove,
}: {
  account: DnsAccount;
  busy: boolean;
  onEdit: () => void;
  onCheck: () => void;
  onRemove: () => void;
}) {
  const { t, i18n } = useTranslation("dns");
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 border-b py-3 last:border-b-0">
      <div className="grid min-w-0 gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="text-sm font-medium">{account.name}</span>
          <span className="text-xs text-muted">{t(`kinds.${account.kind}`)}</span>
          <MonoValue value={account.accessKeyId} className="text-xs text-muted" />
        </div>
        {account.lastCheckError !== null && (
          <p className="text-xs text-bad">
            {account.lastCheckError}
            {account.lastCheckAt !== null && ` (${formatDateTime(account.lastCheckAt, i18n.language)})`}
          </p>
        )}
        <ul className="grid gap-1.5" aria-label={t("zones")}>
          {account.zones.map((zone) => (
            <ZoneLine key={zone.id} zone={zone} />
          ))}
        </ul>
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={t("menuFor", { name: account.name })}
          className="flex size-8 items-center justify-center rounded-sm hover:bg-wash data-[state=open]:bg-wash"
        >
          <MoreHorizontal aria-hidden="true" className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem onSelect={onEdit}>{t("edit")}</DropdownMenuItem>
          <DropdownMenuItem disabled={busy} onSelect={onCheck}>
            {t("check")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem destructive onSelect={onRemove}>
            {t("remove")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
}

function NameRow({ name, onPoint }: { name: DnsName; onPoint: () => void }) {
  const { t } = useTranslation("dns");
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 border-b py-2.5 last:border-b-0">
      <DnsLamp state={name.state} />
      <div className="min-w-0">
        <p className="flex flex-wrap items-baseline gap-x-2">
          <span className="font-mono text-sm break-all">{name.name}</span>
          <span className="text-xs text-muted">
            {name.services.map(({ project, service }) => `${project}/${service}`).join(", ")}
          </span>
        </p>
        <p className="text-xs text-muted">
          <LeadsTo name={name} />
          {name.locked !== null && ` · ${t(`locked.${name.locked}`, { zone: name.zone })}`}
        </p>
      </div>
      {name.locked === null && (
        <Button
          size="sm"
          onClick={onPoint}
          aria-label={t(name.state === "here" ? "changeNamed" : "pointNamed", { name: name.name })}
        >
          {t(name.state === "here" ? "change" : "point")}
        </Button>
      )}
    </li>
  );
}

const inWords = (leads: readonly string[], nowhere: string) =>
  leads.length === 0 ? nowhere : leads.join(", ");

function ChangeRow({ change, onLog, onUndo }: { change: DnsChange; onLog: () => void; onUndo: () => void }) {
  const { t, i18n } = useTranslation("dns");
  const { from, to, changedBy, changedAt } = change;
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 border-b py-2.5 last:border-b-0">
      <div className="min-w-0">
        <p className="font-mono text-sm break-all">{change.name}</p>
        <p className="text-xs text-muted">
          <span className="font-mono wrap-anywhere">
            {inWords(from, t("nowhere"))} → {inWords(to, t("nowhere"))}
          </span>
          {" · "}
          {formatDateTime(changedAt, i18n.language)}
          {changedBy !== null && ` · ${changedBy}`}
          {change.undone && ` · ${t("changes.undone")}`}
        </p>
      </div>
      <div className="flex items-center gap-1">
        {change.actionId !== null && (
          <Button
            size="sm"
            variant="ghost"
            onClick={onLog}
            aria-label={t("changes.logOf", { name: change.name })}
          >
            {t("changes.log")}
          </Button>
        )}
        {change.canUndo && (
          <Button size="sm" onClick={onUndo} aria-label={t("changes.undoNamed", { name: change.name })}>
            {t("changes.undo")}
          </Button>
        )}
      </div>
    </li>
  );
}

/** One part of the page: loading, failed, or there. */
function Part({
  title,
  action,
  query,
  children,
}: {
  title: string;
  action?: ReactNode;
  query: { isPending: boolean; error: unknown; refetch: () => unknown };
  children: ReactNode;
}) {
  const { t } = useTranslation("common");
  return (
    <section className="grid gap-3" aria-label={title}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="eyebrow">{title}</h3>
        {action}
      </div>
      {query.isPending ? (
        <Skeleton className="h-20" />
      ) : query.error !== null ? (
        <ErrorState message={errorMessage(query.error, t)} onRetry={() => query.refetch()} />
      ) : (
        children
      )}
    </section>
  );
}

/** The accounts the panel writes DNS records with, where the names it answers on lead, and what it changed. */
export function DnsPage() {
  const { t } = useTranslation(["dns", "common"]);
  const queryClient = useQueryClient();
  const accounts = useQuery(dnsAccountsQuery);
  const hasAccounts = (accounts.data?.accounts.length ?? 0) > 0;
  const names = useQuery({ ...dnsNamesQuery, enabled: hasAccounts });
  const changes = useQuery(dnsChangesQuery);
  const [pending, setPending] = useState<Pending | null>(null);
  const [checking, setChecking] = useState<string | null>(null);
  const log = useFollowedAction();
  useDnsRefresh();
  const refresh = () => queryClient.invalidateQueries({ queryKey: dnsKey });
  const close = () => setPending(null);

  const check = async ({ id, name }: DnsAccount) => {
    setChecking(id);
    try {
      const { lastCheckError } = await dnsApi.checkAccount(id);
      if (lastCheckError === null) {
        toast.success(t("account.checked", { name }));
      } else {
        toast.error(t("account.checkFailed", { name }), lastCheckError);
      }
      await refresh();
    } catch (failure) {
      toast.error(t("account.checkFailed", { name }), errorMessage(failure, t));
    } finally {
      setChecking(null);
    }
  };

  const connect = (
    <Button
      variant="primary"
      icon={<Plus aria-hidden="true" className="size-4" />}
      onClick={() => setPending({ kind: "account", account: null })}
    >
      {t("account.connect")}
    </Button>
  );
  const sorted = [...(names.data?.names ?? [])].sort(
    (a, b) => stateRank[a.state] - stateRank[b.state] || a.name.localeCompare(b.name),
  );

  return (
    <div className="grid gap-8 px-4 py-6 md:px-6 lg:px-8">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <SectionIntro pictogram="domain" title={t("title")} description={t("description")} />
        {hasAccounts && connect}
      </div>

      {accounts.data !== undefined && !hasAccounts ? (
        <EmptyState
          illustration="no-domains"
          title={t("empty.title")}
          description={t("empty.description")}
          action={connect}
        />
      ) : (
        <Part title={t("accounts")} query={accounts}>
          <ul className="border-y">
            {accounts.data?.accounts.map((account) => (
              <AccountRow
                key={account.id}
                account={account}
                busy={checking === account.id}
                onEdit={() => setPending({ kind: "account", account })}
                onCheck={() => check(account)}
                onRemove={() => setPending({ kind: "remove", account })}
              />
            ))}
          </ul>
        </Part>
      )}

      {hasAccounts && (
        <Part
          title={t("names.title")}
          query={names}
          action={
            <Tooltip content={t("names.otherHint")}>
              <Button onClick={() => setPending({ kind: "point", name: null })}>{t("names.other")}</Button>
            </Tooltip>
          }
        >
          {names.data?.problems.map(({ account, zone, message }) => (
            <FormBanner key={`${account}/${zone}`} tone="warning" title={t("names.unread", { zone })}>
              {message}
            </FormBanner>
          ))}
          {sorted.length === 0 ? (
            <p className="text-sm text-muted">{t("names.none")}</p>
          ) : (
            <ul className="border-y">
              {sorted.map((name) => (
                <NameRow
                  key={name.name}
                  name={name}
                  onPoint={() => setPending({ kind: "point", name: name.name })}
                />
              ))}
            </ul>
          )}
        </Part>
      )}

      {(changes.data?.changes.length ?? 0) > 0 && (
        <Part title={t("changes.title")} query={changes}>
          <ul className="border-y">
            {changes.data?.changes.map((change) => (
              <ChangeRow
                key={change.id}
                change={change}
                onLog={() => change.actionId !== null && log.follow(change.actionId)}
                onUndo={() => setPending({ kind: "undo", change })}
              />
            ))}
          </ul>
        </Part>
      )}

      {pending?.kind === "account" && (
        <AccountDialog account={pending.account} onClose={close} onSaved={refresh} />
      )}
      {pending?.kind === "point" && (
        <PointDialog name={pending.name} onClose={close} onStarted={log.follow} />
      )}
      <ConfirmDialog
        open={pending?.kind === "remove"}
        onOpenChange={(open) => !open && close()}
        title={t("removal.title")}
        description={
          pending?.kind === "remove" ? t("removal.description", { name: pending.account.name }) : undefined
        }
        confirmLabel={t("remove")}
        onConfirm={async () => {
          if (pending?.kind === "remove") {
            await dnsApi.removeAccount(pending.account.id);
            await refresh();
            toast.success(t("removal.done", { name: pending.account.name }));
          }
        }}
      />
      <ConfirmDialog
        open={pending?.kind === "undo"}
        onOpenChange={(open) => !open && close()}
        title={t("undoing.title")}
        description={
          pending?.kind === "undo"
            ? t("undoing.description", {
                name: pending.change.name,
                from: inWords(pending.change.to, t("nowhere")),
                to: inWords(pending.change.from, t("nowhere")),
              })
            : undefined
        }
        confirmLabel={t("changes.undo")}
        tone="primary"
        onConfirm={async () => {
          if (pending?.kind === "undo") {
            const { id } = await dnsApi.undo(pending.change.id);
            await refresh();
            log.follow(id);
          }
        }}
      />
      {log.dialog}
    </div>
  );
}
