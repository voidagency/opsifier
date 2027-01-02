import type { DnsName, DomainEntry, DomainTlsState, ExposedPorts } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Pencil, Plus, Star, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../../../lib/forms";
import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Lamp,
  MonoValue,
  Pictogram,
  Skeleton,
  Tooltip,
  toast,
  type VisualState,
} from "../../../../ui";
import { useFollowedAction } from "../../../activity/FollowedAction";
import { useProjectRole } from "../../../auth/identity";
import { recordNameOf, useDnsNames } from "../../../dns/api";
import { DnsLead } from "../../../dns/DnsLead";
import { PointDialog } from "../../../dns/PointDialog";
import { AddressUse } from "../../../registry/projects/AddressUse";
import { useOpenSite } from "../../../server-purpose/open-site";
import { DomainProtectionLamp } from "../../../server-purpose/ProtectionIndicator";
import { domainsQuery, serviceKey, serviceQuery, useServiceParams } from "../../api";
import { useServiceNode } from "../../detail";
import { basicAuthExceptionsQuery } from "../security/api";
import { domainsApi, domainTlsQuery, exposedPortsQuery } from "./api";
import { DomainDialog, requestOf } from "./DomainDialog";
import { PortLead } from "./PortLead";

/** What a program listens on changes as it starts: asked again this often while the domains are on the screen. */
const PORTS_REFRESH_MS = 15_000;

type Pending =
  | { kind: "create" }
  | { kind: "edit"; domain: DomainEntry }
  | { kind: "delete"; domain: DomainEntry }
  | { kind: "primary"; domain: DomainEntry }
  | { kind: "point"; name: string };

const tlsStates: Record<DomainTlsState, VisualState> = {
  issued: "running",
  expiring: "degraded",
  expired: "failed",
  pending: "progress",
  none: "stopped",
  unreadable: "failed",
  unverified: "unknown",
};

/**
 * The certificate of a domain: its lamp, and in words what the lamp stands for. Only what the proxy
 * really holds counts, so a panel that can't find out says that, rather than what the domain asked for.
 */
function CertificateState({ domain, tls }: { domain: DomainEntry; tls: DomainTlsState | undefined }) {
  const { t } = useTranslation("service-domains");
  const label = !domain.https
    ? t("httpOnly")
    : tls === undefined
      ? t("certificate.unknown")
      : t(`certificate.${tls}`);
  const state = !domain.https ? "stopped" : tls === undefined ? "unknown" : tlsStates[tls];
  return (
    <span className="inline-flex items-center gap-1.5 text-muted" title={label}>
      <Pictogram name="certificate" size={16} />
      <Lamp state={state} label={label} />
    </span>
  );
}

function DomainRow({
  domain,
  service,
  node,
  tls,
  dns,
  ports,
  exempt,
  registry,
  mayChange,
  onUsePort,
  onEdit,
  onDelete,
  onMakePrimary,
  onPoint,
}: {
  domain: DomainEntry;
  service: string;
  /** The node that serves it, or null for the panel's own server. */
  node: string | null;
  tls: DomainTlsState | undefined;
  /** Where its name leads, when the panel holds its records. */
  dns: DnsName | undefined;
  /** What the service can be reached on. Not known while it doesn't run as it should. */
  ports: ExposedPorts | undefined;
  /** An exception of the service's basic auth names this domain. */
  exempt: boolean;
  /** It leads to an image registry: Docker is given its name alone, and there is no page to open. */
  registry: boolean;
  /** Whoever looks may change it, and not only see it. */
  mayChange: boolean;
  onUsePort: (port: number) => Promise<void>;
  onEdit: () => void;
  onDelete: () => void;
  onMakePrimary: () => void;
  onPoint: (name: string) => void;
}) {
  const { t } = useTranslation(["service-domains", "registry"]);
  const openSite = useOpenSite(node);
  return (
    <li className="grid grid-cols-[auto_auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1 border-b py-2.5 last:border-b-0 sm:grid-cols-[auto_auto_minmax(0,1fr)_auto]">
      <CertificateState domain={domain} tls={tls} />
      {domain.primary ? (
        <Tooltip content={t("primary")}>
          <span role="img" className="flex size-7 items-center justify-center" aria-label={t("primary")}>
            <Star aria-hidden="true" className="size-4 fill-current text-ink" />
          </span>
        </Tooltip>
      ) : domain.wildcard || domain.redirectTo !== null || !mayChange ? (
        <span aria-hidden="true" className="size-7" />
      ) : (
        <Tooltip content={t("makePrimary")}>
          <Button size="icon-sm" variant="ghost" aria-label={t("makePrimary")} onClick={onMakePrimary}>
            <Star aria-hidden="true" className="size-4 text-off" />
          </Button>
        </Tooltip>
      )}
      <span className="grid min-w-0 gap-0.5">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="flex min-w-0 items-center gap-2">
            <DomainProtectionLamp
              node={node}
              host={domain.host}
              path={domain.path}
              wildcard={domain.wildcard}
            />
            <MonoValue
              value={registry ? domain.host : domain.url}
              copy
              copyLabel={t(registry ? "registry:domains.copy" : "copyUrl")}
              truncate
              className="min-w-0 text-sm"
            />
          </span>
          {!domain.https && <span className="text-xs whitespace-nowrap text-muted">{t("httpOnly")}</span>}
          {domain.wildcard && <Badge tone="accent">{t("wildcard")}</Badge>}
          {domain.stripPath && domain.path !== "/" && <Badge>{t("pathStripped")}</Badge>}
          {exempt && <Badge>{t("noBasicAuth")}</Badge>}
          {domain.passwordAskedBy === "service" && !registry && <Badge>{t("ownPassword")}</Badge>}
        </span>
        {registry ? null : domain.redirectTo === null ? (
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted">
            <span aria-hidden="true">→</span>
            <MonoValue value={domain.internalUrl} copy copyLabel={t("copyInternal")} truncate />
          </span>
        ) : (
          <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-muted">
            {t("sendsOnTo")}
            <MonoValue value={domain.redirectTo} truncate />
          </span>
        )}
        {domain.redirectTo === null && (
          <PortLead service={service} port={domain.port} known={ports} onUse={mayChange ? onUsePort : null} />
        )}
        <DnsLead name={dns} onPoint={onPoint} />
      </span>
      <span className="col-span-full flex items-center justify-end gap-1 sm:col-span-1">
        {!domain.wildcard && !registry && (
          <Tooltip content={t("open")}>
            <a
              href={domain.url}
              target="_blank"
              rel="noreferrer noopener"
              onClick={(event) => openSite(event, domain.url)}
              aria-label={t("open")}
              className="flex size-8 items-center justify-center rounded-sm text-muted hover:bg-wash hover:text-ink"
            >
              <ExternalLink aria-hidden="true" className="size-4" />
            </a>
          </Tooltip>
        )}
        {mayChange && (
          <>
            <Tooltip content={t("edit")}>
              <Button size="icon" variant="ghost" aria-label={t("edit")} onClick={onEdit}>
                <Pencil aria-hidden="true" className="size-4" />
              </Button>
            </Tooltip>
            <Tooltip content={t("delete")}>
              <Button size="icon" variant="ghost" aria-label={t("delete")} onClick={onDelete}>
                <Trash2 aria-hidden="true" className="size-4" />
              </Button>
            </Tooltip>
          </>
        )}
      </span>
    </li>
  );
}

export function DomainsTab({
  composeServices,
  registry = false,
}: {
  composeServices?: readonly string[];
  /** For an image registry, whose domains only pick a name. */
  registry?: boolean;
} = {}) {
  const { t } = useTranslation(["service-domains", "registry", "common"]);
  const { project, service } = useServiceParams();
  const queryClient = useQueryClient();
  const node = useServiceNode(project, service);
  const role = useProjectRole(project);
  // Every password for a registry goes where its addresses lead: they are for whoever gives its accesses out.
  const mayChange = !registry || role === "admin" || role === "maintainer";
  const { data, isPending, isError, error, refetch } = useQuery(domainsQuery(project, service));
  // Only for an app: what else a box listens on is its own affair, and nobody's site. Between two versions, what
  // listens says nothing of the one that stays.
  const { data: settled = false } = useQuery({
    ...serviceQuery(project, service),
    staleTime: Number.POSITIVE_INFINITY,
    select: ({ type, status, activeAction }) =>
      type === "app" && status === "running" && activeAction === null,
  });
  const { data: ports } = useQuery({
    ...exposedPortsQuery(project, service),
    enabled: settled,
    refetchInterval: PORTS_REFRESH_MS,
  });
  // One more name for a site leads where its main one does. The services of a stack each have a port of their own.
  const sitePort =
    composeServices === undefined ? data?.domains.find(({ primary }) => primary)?.port : undefined;
  // What the proxy really holds. A panel that can't say falls back to what the domain is set up to do.
  const { data: tls } = useQuery(domainTlsQuery);
  const tlsById = useMemo(
    () =>
      new Map(
        tls?.domains.flatMap((domain) =>
          domain.destination === "service" ? [[domain.id, domain.tls] as const] : [],
        ),
      ),
    [tls],
  );
  // The domains an exception spares the service's basic auth. A role that can't read them sees none.
  const { data: exceptions } = useQuery(basicAuthExceptionsQuery(project, service));
  const exempt = useMemo(
    () => new Set(exceptions?.exceptions.flatMap(({ kind, value }) => (kind === "domain" ? [value] : []))),
    [exceptions],
  );
  const [pending, setPending] = useState<Pending | null>(null);
  const dnsOf = useDnsNames();
  const log = useFollowedAction();

  const refresh = () => queryClient.invalidateQueries({ queryKey: serviceKey(project, service) });
  // Done at once: where it leads now, nobody answers.
  const leadTo = async ({ id, host, port: before }: DomainEntry, port: number) => {
    try {
      // The whole of it is sent, and somebody can have changed the rest of it since this page read it.
      const { domains } = await queryClient.fetchQuery({ ...domainsQuery(project, service), staleTime: 0 });
      const domain = domains.find((one) => one.id === id);
      if (domain === undefined || domain.port !== before) {
        toast.error(t("portLead.changed", { host }));
        return;
      }
      await domainsApi.update(project, service, id, { ...requestOf(domain), port });
      await refresh();
      toast.success(t("updated"), t("portLead.used", { host: domain.host, port }));
    } catch (failure) {
      toast.error(errorMessage(failure, t));
    }
  };
  const close = () => setPending(null);

  if (isPending) {
    return (
      <div className="grid max-w-[1100px] gap-3 px-4 py-6 md:px-6 lg:px-8">
        <Skeleton className="h-6" />
      </div>
    );
  }

  if (isError) {
    return (
      <div className="px-4 py-6 md:px-6 lg:px-8">
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      </div>
    );
  }

  const add = (
    <Button
      variant="primary"
      icon={<Plus aria-hidden="true" className="size-4" />}
      onClick={() => setPending({ kind: "create" })}
    >
      {t("add")}
    </Button>
  );

  return (
    <div className="grid gap-6 px-4 py-6 md:px-6 lg:px-8">
      {data.domains.length === 0 ? (
        <EmptyState
          illustration="no-domains"
          title={t("empty.title")}
          description={t("empty.description")}
          action={mayChange ? add : undefined}
        />
      ) : (
        <div className="grid max-w-[1100px] gap-4">
          <ul className="border-y">
            {data.domains.map((domain) => (
              <DomainRow
                key={domain.id}
                domain={domain}
                service={service}
                node={node}
                tls={tlsById.get(domain.id)}
                dns={dnsOf(recordNameOf(domain))}
                ports={settled ? ports : undefined}
                exempt={exempt.has(domain.id)}
                registry={registry}
                mayChange={mayChange}
                onUsePort={(port) => leadTo(domain, port)}
                onEdit={() => setPending({ kind: "edit", domain })}
                onDelete={() => setPending({ kind: "delete", domain })}
                onMakePrimary={() => setPending({ kind: "primary", domain })}
                onPoint={(name) => setPending({ kind: "point", name })}
              />
            ))}
          </ul>
          <p className="max-w-[640px] text-xs text-muted">
            {t(registry ? "registry:domains.hint" : "internalHint")}
          </p>
          {registry && <p className="max-w-[640px] text-xs text-muted">{t("registry:domains.keepers")}</p>}
          {mayChange && <div>{add}</div>}
        </div>
      )}

      <DomainDialog
        open={pending?.kind === "create" || pending?.kind === "edit"}
        project={project}
        service={service}
        domain={pending?.kind === "edit" ? pending.domain : undefined}
        startPort={sitePort}
        exempt={pending?.kind === "edit" && exempt.has(pending.domain.id)}
        composeServices={composeServices}
        registry={registry}
        onOpenChange={(open) => {
          if (!open) {
            close();
          }
        }}
        onSaved={refresh}
        onPointed={log.follow}
      />

      <ConfirmDialog
        open={pending?.kind === "delete"}
        onOpenChange={(open) => !open && close()}
        title={t("deleteDialog.title")}
        description={
          pending?.kind === "delete"
            ? t(registry ? "registry:domains.delete" : "deleteDialog.description", {
                url: registry ? pending.domain.host : pending.domain.url,
              })
            : undefined
        }
        confirmLabel={t("deleteDialog.confirm")}
        onConfirm={async () => {
          if (pending?.kind === "delete") {
            await domainsApi.remove(project, service, pending.domain.id);
            await refresh();
            toast.success(t("deleted"));
          }
        }}
      >
        {registry && pending?.kind === "delete" && (
          <AddressUse project={project} service={service} host={pending.domain.host} />
        )}
      </ConfirmDialog>

      <ConfirmDialog
        open={pending?.kind === "primary"}
        onOpenChange={(open) => !open && close()}
        title={t("primaryDialog.title")}
        description={
          pending?.kind === "primary"
            ? t(registry ? "registry:domains.primary" : "primaryDialog.description", {
                host: pending.domain.host,
              })
            : undefined
        }
        confirmLabel={t("primaryDialog.confirm")}
        tone="primary"
        onConfirm={async () => {
          if (pending?.kind === "primary") {
            await domainsApi.makePrimary(project, service, pending.domain.id);
            await refresh();
            toast.success(t("primaryMoved"), registry ? undefined : t("primaryMovedHint"));
          }
        }}
      />
      {pending?.kind === "point" && (
        <PointDialog name={pending.name} onClose={close} onStarted={log.follow} />
      )}
      {log.dialog}
    </div>
  );
}
