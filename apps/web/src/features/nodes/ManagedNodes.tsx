import type { ManagedNode, NodeCommand } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, Plus } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  formatBytes,
  formatDateTime,
  formatDuration,
  formatRelativeTime,
  formatTimeOfDay,
} from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  ErrorState,
  Lamp,
  Skeleton,
  stateFromNode,
  toast,
} from "../../ui";
import { VisitorsDialog, VisitorsFact } from "../direct-visitors/VisitorsDialog";
import { AccessDialog, hasAccessToGive, useAccessOf } from "./AccessDialog";
import { nodesApi, nodesKey, nodesQuery } from "./api";
import { NodeCommandDialog, NodeFormDialog, RemoveNodeDialog } from "./NodeDialogs";
import { NodeProblem } from "./NodeProblem";
import { NodeVersion } from "./NodeVersion";
import { ServerMenu, useServerDoor } from "./ServerMenu";
import { Strays } from "./Strays";
import { type PanelServerEntry, useServers } from "./servers";

const REFRESH_MS = 5_000;

/** What the panel knows of the server: where it is, what it is made of and what it was given. */
function Facts({ node }: { node: ManagedNode }) {
  const { t, i18n } = useTranslation("nodes");
  const { details } = node;
  const access = useAccessOf()(node);
  const system = details?.system ?? null;
  const facts = [
    details?.address == null
      ? null
      : `${details.address}${details.port === null || details.port === 22 ? "" : `:${details.port}`}`,
    system?.os,
    system?.cpus == null ? null : t("page.cores", { count: system.cpus }),
    system?.memoryBytes == null ? null : formatBytes(system.memoryBytes),
    system?.dockerVersion == null ? null : `Docker ${system.dockerVersion}`,
    node.version === null ? null : `Opsifier ${node.version}`,
  ].filter((fact): fact is string => typeof fact === "string");
  const siteIp = system?.serverIp ?? null;
  const visitors = node.status === "connected" ? details?.visitors : null;

  return (
    <div className="grid gap-1 text-xs text-muted">
      {facts.length > 0 && <p className="break-words">{facts.join(" · ")}</p>}
      {siteIp !== null && siteIp !== details?.address && <p>{t("page.site", { ip: siteIp })}</p>}
      {(visitors === "link" || visitors === "none") && (
        <p className="max-w-[70ch]">{t(`page.visitors.${visitors}`)}</p>
      )}
      {details !== null && details.hostKeys.length > 0 && <VisitorsFact node={node.name} />}
      {hasAccessToGive(node) && (
        <p className="break-words">
          {access.length === 0
            ? t("access.none")
            : t("access.given", { what: new Intl.ListFormat(i18n.language).format(access) })}
        </p>
      )}
      {node.status !== "connected" && node.status !== "waiting" && (
        <p title={node.lastSeenAt === null ? undefined : formatDateTime(node.lastSeenAt, i18n.language)}>
          {node.lastSeenAt === null
            ? t("page.neverSeen")
            : t("page.lastSeen", { when: formatRelativeTime(node.lastSeenAt, i18n.language) })}
        </p>
      )}
      {details !== null && details.commandExpiresAt !== null && (
        <p>{t("page.commandUntil", { when: formatTimeOfDay(details.commandExpiresAt, i18n.language) })}</p>
      )}
      {details !== null && details.hostKeys.length > 0 && (
        <details>
          <summary className="w-fit cursor-pointer hover:text-ink">{t("page.identity")}</summary>
          <ul className="mt-1 font-mono">
            {details.hostKeys.map(({ keyType, fingerprint }) => (
              <li key={fingerprint} className="break-all">
                {keyType} {fingerprint}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function NodeRow({
  node,
  onEdit,
  onGive,
  onVisitors,
  onCommand,
  onRemove,
}: {
  node: ManagedNode;
  onEdit: () => void;
  onGive: () => void;
  onVisitors: () => void;
  onCommand: (command: NodeCommand) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation(["nodes", "common", "direct-visitors"]);
  const queryClient = useQueryClient();
  const turn = useServerDoor();
  const [pending, setPending] = useState<"command" | "reconnect" | null>(null);
  const joined = node.details !== null && node.details.hostKeys.length > 0;
  const away = node.status !== "connected";
  const problem = node.details?.problem?.code ?? null;

  const run = async (what: "command" | "reconnect") => {
    setPending(what);
    try {
      if (what === "command") {
        onCommand(await nodesApi.command(node.name));
      } else {
        await nodesApi.reconnect(node.name);
        toast.success(t("page.retrying", { node: node.name }));
      }
      await queryClient.invalidateQueries({ queryKey: nodesKey });
    } catch (failure) {
      toast.error(errorMessage(failure, t));
    } finally {
      setPending(null);
    }
  };

  return (
    <li className="grid gap-3 border-b py-4 last:border-b-0">
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3">
        <Lamp state={stateFromNode(node.status)} size="md" decorative className="mt-0.5" />
        <div className="grid min-w-0 gap-1">
          <p className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <span className="font-mono text-base font-medium break-all">{node.name}</span>
            {node.place !== null && <span className="text-sm text-muted">{node.place}</span>}
            <span className="text-sm">
              {t(`status.${node.status}`)}
              {node.status !== "waiting" && (
                <span className="text-muted">
                  {" "}
                  {t("page.since", { duration: formatDuration(node.since, null) })}
                </span>
              )}
            </span>
            {joined && (
              <span className="text-sm text-muted">{t("page.services", { count: node.services })}</span>
            )}
            {node.closed && <Badge tone="busy">{t("closed.tag")}</Badge>}
          </p>
          <Facts node={node} />
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="icon" variant="ghost" aria-label={t("page.menu", { node: node.name })}>
              <MoreHorizontal aria-hidden="true" className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem onSelect={onEdit}>{t("page.edit")}</DropdownMenuItem>
            <DropdownMenuItem onSelect={onGive}>{t("access.menu")}</DropdownMenuItem>
            {joined && <DropdownMenuItem onSelect={onVisitors}>{t("direct-visitors:menu")}</DropdownMenuItem>}
            <DropdownMenuItem onSelect={() => turn({ node, name: node.name, closed: node.closed })}>
              {t(node.closed ? "closed.reopen" : "closed.close")}
            </DropdownMenuItem>
            {away && joined && (
              <DropdownMenuItem onSelect={() => run("reconnect")}>{t("page.reconnect")}</DropdownMenuItem>
            )}
            {away && (
              <DropdownMenuItem onSelect={() => run("command")}>{t("page.newCommand")}</DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem destructive onSelect={onRemove}>
              {t("page.remove")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <NodeProblem node={node}>
        {problem === "command_expired" || problem === "identity_changed" || problem === "key_refused" ? (
          <Button size="sm" pending={pending === "command"} onClick={() => run("command")}>
            {t("page.newCommand")}
          </Button>
        ) : (
          joined && (
            <Button size="sm" pending={pending === "reconnect"} onClick={() => run("reconnect")}>
              {t("page.reconnect")}
            </Button>
          )
        )}
      </NodeProblem>
      <NodeVersion node={node} />
      <Strays node={node} />
    </li>
  );
}

/** The panel's own server, first among those it works with. */
function MainRow({ server }: { server: PanelServerEntry }) {
  const { t } = useTranslation("nodes");
  const { name, place, services, closed } = server;
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 border-b py-4">
      <Lamp state="running" size="md" decorative className="mt-0.5" />
      <div className="grid min-w-0 gap-1">
        <p className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
          <span className="text-base font-medium">{name}</span>
          {place !== null && <span className="text-sm text-muted">{place}</span>}
          <span className="text-sm text-muted">{t("page.services", { count: services })}</span>
          {closed && <Badge tone="busy">{t("closed.tag")}</Badge>}
        </p>
        <p className="text-xs text-muted">{t("page.mainHolds")}</p>
      </div>
      <ServerMenu server={server} />
    </li>
  );
}

/** Settings, Nodes: the servers this panel manages beside its own, and how to add, change or remove one. */
export function ManagedNodes() {
  const { t } = useTranslation(["nodes", "common"]);
  const { data, isPending, isError, error, refetch } = useQuery({
    ...nodesQuery,
    refetchInterval: REFRESH_MS,
  });
  const [main] = useServers();
  const [form, setForm] = useState<{ node: ManagedNode | null } | null>(null);
  const [giving, setGiving] = useState<ManagedNode | null>(null);
  const [sending, setSending] = useState<ManagedNode | null>(null);
  const [issued, setIssued] = useState<NodeCommand | null>(null);
  const [removing, setRemoving] = useState<ManagedNode | null>(null);

  const add = (
    <Button
      variant="primary"
      icon={<Plus aria-hidden="true" className="size-4" />}
      onClick={() => setForm({ node: null })}
    >
      {t("page.add")}
    </Button>
  );

  return (
    <section className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-md font-medium">{t("page.title")}</h2>
          <p className="mt-1 max-w-[70ch] text-sm text-muted">{t("page.description")}</p>
        </div>
        {data !== undefined && data.nodes.length > 0 && add}
      </div>
      {isPending ? (
        <Skeleton className="h-24" />
      ) : isError ? (
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      ) : data.nodes.length === 0 ? (
        <EmptyState
          illustration="no-services"
          title={t("page.emptyTitle")}
          description={t("page.emptyDescription")}
          action={add}
        />
      ) : (
        <ul className="border-y">
          {main !== undefined && <MainRow server={main} />}
          {data.nodes.map((node) => (
            <NodeRow
              key={node.id}
              node={node}
              onEdit={() => setForm({ node })}
              onGive={() => setGiving(node)}
              onVisitors={() => setSending(node)}
              onCommand={setIssued}
              onRemove={() => setRemoving(node)}
            />
          ))}
        </ul>
      )}
      <NodeFormDialog
        node={form?.node ?? null}
        open={form !== null}
        onOpenChange={(open) => !open && setForm(null)}
        onCommand={setIssued}
      />
      {giving !== null && <AccessDialog node={giving} onClose={() => setGiving(null)} />}
      {sending !== null && <VisitorsDialog node={sending.name} onClose={() => setSending(null)} />}
      {issued !== null && (
        <NodeCommandDialog issued={issued} onClose={() => setIssued(null)} onGive={setGiving} />
      )}
      {removing !== null && <RemoveNodeDialog node={removing} onClose={() => setRemoving(null)} />}
    </section>
  );
}
