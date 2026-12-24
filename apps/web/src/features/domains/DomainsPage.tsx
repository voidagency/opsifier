import type { DnsName, DomainTlsState, OverviewDomain } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Pencil, Plus, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import {
  Button,
  ConfirmDialog,
  countStates,
  EmptyState,
  ErrorState,
  HealthSummary,
  Lamp,
  MonoValue,
  PageHeader,
  Pictogram,
  Skeleton,
  Tooltip,
  toast,
  type VisualState,
} from "../../ui";
import { useFollowedAction } from "../activity/FollowedAction";
import { useCurrentUser } from "../auth/session";
import { recordNameOf, useDnsNames } from "../dns/api";
import { DnsLead } from "../dns/DnsLead";
import { PointDialog } from "../dns/PointDialog";
import { isShown, useChosenNode } from "../nodes/chosen";
import { NodeTag } from "../nodes/NodeTag";
import { NothingOnNode } from "../nodes/NothingOnNode";
import { useOpenSite } from "../server-purpose/open-site";
import { DomainProtectionLamp } from "../server-purpose/ProtectionIndicator";
import { addressOf, domainsOverviewKey, domainsOverviewQuery, overviewApi } from "./api";
import { DomainFormDialog } from "./DomainFormDialog";
import { DnsTargets, MissingNodes } from "./NodesOfDomains";

const tlsStates: Record<DomainTlsState, VisualState> = {
  issued: "running",
  expiring: "degraded",
  expired: "failed",
  pending: "progress",
  none: "stopped",
  unreadable: "failed",
  unverified: "unknown",
};

function DomainRow({
  domain,
  dns,
  canChange,
  onEdit,
  onDelete,
  onPoint,
}: {
  domain: OverviewDomain;
  /** Where its name leads, when the panel holds its records. */
  dns: DnsName | undefined;
  canChange: boolean;
  onEdit: () => void;
  onDelete: () => void;
  onPoint: (name: string) => void;
}) {
  const { t } = useTranslation("domains");
  const node = domain.node ?? null;
  const openSite = useOpenSite(node);
  const stateLabel = t(`tls.${domain.tls}`);
  const service = domain.destination === "service" ? `${domain.projectName}/${domain.serviceName}` : "";
  const target =
    domain.destination === "custom"
      ? domain.servers.map((server) => server.url).join(", ")
      : domain.redirectTo === null
        ? `${service} → ${domain.internalUrl}`
        : t("sendsOnTo", { service, host: domain.redirectTo });
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 border-b py-2.5 last:border-b-0">
      <span className="inline-flex items-center gap-1.5 text-muted" title={stateLabel}>
        <Pictogram name="certificate" size={16} />
        <Lamp state={tlsStates[domain.tls]} label={stateLabel} />
        <DomainProtectionLamp node={node} host={domain.host} path={domain.path} wildcard={domain.wildcard} />
      </span>
      <div className="min-w-0">
        {/* On a phone the address keeps the whole line, and the node goes under it. */}
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <MonoValue value={domain.url} truncate className="min-w-0 max-w-full text-sm" />
          <NodeTag node={node} />
        </span>
        <p className="truncate font-mono text-xs text-muted" title={target}>
          {target}
        </p>
        <DnsLead name={dns} onPoint={onPoint} />
      </div>
      <div className="flex items-center gap-0.5">
        <Tooltip content={t("open")}>
          <a
            href={domain.url}
            target="_blank"
            rel="noreferrer noopener"
            onClick={domain.wildcard ? undefined : (event) => openSite(event, domain.url)}
            aria-label={t("open")}
            className="flex size-8 items-center justify-center rounded-sm text-muted hover:bg-wash hover:text-ink"
          >
            <ExternalLink aria-hidden="true" className="size-4" />
          </a>
        </Tooltip>
        {canChange && (
          <>
            <Tooltip content={t("edit")}>
              <Button size="icon" variant="ghost" aria-label={t("edit")} onClick={onEdit}>
                <Pencil aria-hidden="true" className="size-4" />
              </Button>
            </Tooltip>
            <Tooltip content={t("remove")}>
              <Button size="icon" variant="ghost" aria-label={t("remove")} onClick={onDelete}>
                <Trash2 aria-hidden="true" className="size-4" />
              </Button>
            </Tooltip>
          </>
        )}
      </div>
    </li>
  );
}

const hostLabel = (domain: OverviewDomain) => domain.url.replace(/^https?:\/\//, "");

export function DomainsPage() {
  const { t } = useTranslation(["domains", "common"]);
  const queryClient = useQueryClient();
  const user = useCurrentUser();
  const { data, isPending, isError, error, refetch } = useQuery(domainsOverviewQuery);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<OverviewDomain | null>(null);
  const [deleting, setDeleting] = useState<OverviewDomain | null>(null);
  const [pointing, setPointing] = useState<string | null>(null);
  const [filter, setFilter] = useState<VisualState | null>(null);
  const dnsOf = useDnsNames();
  const log = useFollowedAction();

  const node = useChosenNode();
  const domains = useMemo(
    () => (data?.domains ?? []).filter((domain) => isShown(node, domain.node)),
    [node, data],
  );
  const counts = useMemo(() => countStates(domains.map((domain) => tlsStates[domain.tls])), [domains]);
  const sorted = useMemo(
    () =>
      [...domains].sort(
        (a, b) => stateRank(tlsStates[a.tls]) - stateRank(tlsStates[b.tls]) || a.host.localeCompare(b.host),
      ),
    [domains],
  );
  const shown = filter === null ? sorted : sorted.filter((domain) => tlsStates[domain.tls] === filter);

  const remove = async () => {
    if (deleting === null) {
      return false;
    }
    await (deleting.destination === "custom"
      ? overviewApi.deleteCustom(deleting.node ?? null, deleting.id)
      : overviewApi.deleteService(deleting.projectName, deleting.serviceName, deleting.id));
    await queryClient.invalidateQueries({ queryKey: domainsOverviewKey });
    toast.success(t("deleted"));
    return true;
  };

  const managed = data?.managedProjects ?? null;
  const canAdd = data !== undefined && (managed === null || managed.length > 0);
  const canChange = (domain: OverviewDomain) =>
    domain.destination === "custom"
      ? user?.role === "admin"
      : managed === null || managed.includes(domain.projectName);

  const addButton = canAdd ? (
    <Button
      variant="primary"
      icon={<Plus aria-hidden="true" className="size-4" />}
      onClick={() => setCreating(true)}
    >
      {t("add")}
    </Button>
  ) : undefined;

  return (
    <>
      <PageHeader title={t("title")} description={t("description")} actions={addButton} />
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 px-4 py-6 md:px-6 lg:px-8">
        {isPending ? (
          <div className="grid gap-3">
            <Skeleton className="h-16" />
            <Skeleton className="h-10" />
            <Skeleton className="h-10" />
          </div>
        ) : isError ? (
          <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
        ) : domains.length === 0 && node !== null ? (
          <>
            <MissingNodes overview={data} node={node} />
            <NothingOnNode node={node} />
          </>
        ) : domains.length === 0 ? (
          <EmptyState
            illustration="no-domains"
            title={t("empty.title")}
            description={t("empty.description", { ip: data.serverIp ?? t("empty.yourServer") })}
            action={addButton}
          />
        ) : (
          <>
            <MissingNodes overview={data} node={node} />
            <HealthSummary counts={counts} selected={filter} onSelect={setFilter} />
            <ul className="border-t">
              {shown.map((domain) => (
                <DomainRow
                  key={`${domain.destination}:${domain.id}`}
                  domain={domain}
                  dns={dnsOf(recordNameOf(domain))}
                  canChange={canChange(domain)}
                  onPoint={setPointing}
                  onEdit={() => setEditing(domain)}
                  onDelete={() => setDeleting(domain)}
                />
              ))}
            </ul>
            <DnsTargets overview={data} node={node} />
          </>
        )}
      </div>
      <DomainFormDialog
        open={creating || editing !== null}
        onOpenChange={(open) => {
          if (!open) {
            setCreating(false);
            setEditing(null);
          }
        }}
        domain={editing}
        addressOf={(server) => addressOf(data, server)}
        canManageCustom={user?.role === "admin"}
        managedProjects={managed}
        onPointed={log.follow}
      />
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={t("deleteTitle")}
        description={deleting === null ? undefined : t("deleteDescription", { host: hostLabel(deleting) })}
        confirmLabel={t("remove")}
        onConfirm={remove}
      />
      {pointing !== null && (
        <PointDialog name={pointing} onClose={() => setPointing(null)} onStarted={log.follow} />
      )}
      {log.dialog}
    </>
  );
}

function stateRank(state: VisualState): number {
  return ["failed", "degraded", "unknown", "progress", "running", "stopped"].indexOf(state);
}
