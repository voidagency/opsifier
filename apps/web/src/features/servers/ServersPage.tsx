import type { ProjectMoving, ProjectSummary, ServiceSummary } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Settings } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn";
import { formatBytes } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  Badge,
  Button,
  buttonClass,
  EmptyState,
  ErrorState,
  Input,
  Lamp,
  PageHeader,
  Skeleton,
  stateFromNode,
} from "../../ui";
import { type FollowedAction, useFollowedAction } from "../activity/FollowedAction";
import { useCurrentUser } from "../auth/session";
import { READINGS_GRID, useServerReadings } from "../monitor/EveryServer";
import { nodesQuery } from "../nodes/api";
import { chooseNode, isShown } from "../nodes/chosen";
import { ServerMenu } from "../nodes/ServerMenu";
import { type PanelServerEntry, useServers } from "../nodes/servers";
import { MoveProject } from "../project-move/MoveProject";
import { projectsQuery } from "../projects/api";
import { resourcesKey, type ServiceResources, useAllServiceResources } from "../service-runtime/resources";
import { ServiceChip } from "../services/ServiceRow";
import { serviceTypeLabel, sortServices } from "../services/serviceState";

/** What a project has on one server. */
interface Part {
  project: string;
  moving: ProjectMoving | null;
  services: readonly ServiceSummary[];
  /** The memory they use together. Null while nothing says. */
  memory: number | null;
}

/** What the projects have on a server, as far as the search goes. */
function partsOn(
  key: string,
  projects: readonly ProjectSummary[],
  resources: ReadonlyMap<string, ServiceResources>,
  matches: (project: string, service: ServiceSummary) => boolean,
): Part[] {
  return projects.flatMap((project) => {
    const services = sortServices(
      project.services.filter((service) => isShown(key, service.node) && matches(project.name, service)),
    );
    const used = services
      .map(({ name }) => resources.get(resourcesKey(project.name, name))?.memoryUsedBytes ?? null)
      .filter((bytes) => bytes !== null);
    return services.length === 0
      ? []
      : [
          {
            project: project.name,
            moving: project.moving ?? null,
            services,
            memory: used.length === 0 ? null : used.reduce((total, bytes) => total + bytes, 0),
          },
        ];
  });
}

/**
 * The heaviest first, as they were weighed when their server first said: rows that keep trading places
 * can't be read, let alone clicked.
 */
function useHeaviestFirst(parts: readonly Part[]): Part[] {
  const [weights, setWeights] = useState<ReadonlyMap<string, number> | null>(null);
  const weighed = parts.some(({ memory }) => memory !== null);
  useEffect(() => {
    if (weights === null && weighed) {
      setWeights(new Map(parts.map(({ project, memory }) => [project, memory ?? 0])));
    }
  }, [weights, weighed, parts]);
  const weightOf = ({ project }: Part) => weights?.get(project) ?? 0;
  return [...parts].sort((a, b) => weightOf(b) - weightOf(a) || a.project.localeCompare(b.project));
}

function PartRow({ part, server, moves }: { part: Part; server: string; moves: FollowedAction | null }) {
  const { t } = useTranslation("nodes");
  const { project, moving, services, memory } = part;
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 border-b px-4 py-2 last:border-b-0 md:grid-cols-[minmax(10rem,1fr)_minmax(0,2fr)_auto]">
      <Link
        to="/projects/$project"
        params={{ project }}
        className="min-w-0 truncate font-mono text-sm hover:underline hover:underline-offset-4"
      >
        {project}
      </Link>
      <span className="order-last col-span-2 flex flex-wrap gap-1.5 md:order-none md:col-span-1">
        {services.map((service) => (
          <ServiceChip key={service.name} service={service} link />
        ))}
      </span>
      <span className="flex items-center justify-end gap-3">
        <span
          title={t("servers.memoryOf", { project })}
          className="min-w-14 text-right font-mono text-xs text-muted tabular-nums"
        >
          {memory === null ? "–" : formatBytes(memory)}
        </span>
        {moves !== null && (
          <MoveProject
            project={project}
            from={server}
            moving={moving}
            log={moves}
            size="sm"
            variant="ghost"
          />
        )}
      </span>
    </li>
  );
}

/** One server: how it is doing, then what it runs. */
function ServerSection({
  server,
  parts,
  searching,
  admin,
  moves,
}: {
  server: PanelServerEntry;
  parts: readonly Part[];
  searching: boolean;
  admin: boolean;
  moves: FollowedAction;
}) {
  const { t } = useTranslation("nodes");
  const navigate = useNavigate();
  const { key, node, name, place, closed } = server;
  const ordered = useHeaviestFirst(parts);
  const services = parts.reduce((total, part) => total + part.services.length, 0);
  return (
    <section aria-label={name} className="border-y">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-3">
        <ServerState server={server} admin={admin} />
        <h2 className={cn("min-w-0 truncate text-md font-medium", node !== null && "font-mono")}>{name}</h2>
        {place !== null && <span className="text-sm text-muted">{place}</span>}
        {closed && <Badge tone="busy">{t("closed.tag")}</Badge>}
        <span className="text-sm text-muted">
          {[t("servers.projects", { count: parts.length }), t("page.services", { count: services })].join(
            " · ",
          )}
        </span>
        <div className="ml-auto flex items-center gap-1">
          <Button
            size="sm"
            onClick={() => {
              chooseNode(key);
              void navigate({ to: "/" });
            }}
          >
            {t("servers.only")}
          </Button>
          {admin && <ServerMenu server={server} />}
        </div>
      </div>
      {admin && <ServerGauges server={server} />}
      {ordered.length === 0 ? (
        <p className="px-4 py-3 text-sm text-muted">
          {t(searching ? "servers.noMatch" : "servers.nothing", { server: name })}
        </p>
      ) : (
        <ul>
          {ordered.map((part) => (
            <PartRow key={part.project} part={part} server={key} moves={admin ? moves : null} />
          ))}
        </ul>
      )}
    </section>
  );
}

/** The lamp of a server. An administrator's also tells when its Docker is stopped. */
function ServerState({ server, admin }: { server: PanelServerEntry; admin: boolean }) {
  return admin ? <MeasuredState server={server} /> : <LinkState server={server} />;
}

function LinkState({ server: { node } }: { server: PanelServerEntry }) {
  const { t } = useTranslation("nodes");
  const status = node?.status ?? "connected";
  return <Lamp state={stateFromNode(status)} size="md" label={t(`status.${status}`)} />;
}

function MeasuredState({ server }: { server: PanelServerEntry }) {
  const { state, said } = useServerReadings(server);
  return <Lamp state={state} size="md" label={said} />;
}

function ServerGauges({ server }: { server: PanelServerEntry }) {
  const { wrong, said, readings } = useServerReadings(server);
  return (
    <div className={cn(READINGS_GRID, "border-b px-4 py-3")}>
      {wrong && <p className="col-span-2 text-sm lg:col-span-4">{said}</p>}
      {readings}
    </div>
  );
}

/** Every server side by side: how full each one is, what it runs, and where anything is. */
export function ServersPage() {
  const { t } = useTranslation(["nodes", "services", "common"]);
  const admin = useCurrentUser()?.role === "admin";
  const servers = useServers();
  const nodes = useQuery(nodesQuery);
  const projects = useQuery({ ...projectsQuery, refetchInterval: 5_000 });
  const resources = useAllServiceResources();
  const moves = useFollowedAction();
  const [search, setSearch] = useState("");
  const wanted = search.trim().toLowerCase();

  const list = projects.data?.projects;
  const parts = useMemo(() => {
    const matches = (project: string, service: ServiceSummary) =>
      wanted === "" ||
      [project, service.name, `${project}/${service.name}`, serviceTypeLabel(service.type, t)].some((text) =>
        text.toLowerCase().includes(wanted),
      );
    return new Map(servers.map(({ key }) => [key, partsOn(key, list ?? [], resources, matches)]));
  }, [servers, list, resources, wanted, t]);

  const manage = admin && (
    <Link to="/settings/server/nodes" className={buttonClass("secondary", "md")}>
      <Settings aria-hidden="true" className="size-4" />
      {t("switcher.manage")}
    </Link>
  );
  const failure = nodes.error ?? projects.error;
  return (
    <>
      <PageHeader title={t("servers.title")} description={t("servers.description")} actions={manage} />
      <div className="grid grid-cols-[minmax(0,1fr)] gap-6 px-4 py-6 md:px-6 lg:px-8">
        {failure !== null ? (
          <ErrorState
            message={errorMessage(failure, t)}
            onRetry={() => Promise.all([nodes.refetch(), projects.refetch()])}
          />
        ) : nodes.isPending || projects.isPending ? (
          <Skeleton className="h-40" />
        ) : servers.length === 0 ? (
          <EmptyState
            illustration="no-services"
            title={t("servers.oneTitle")}
            description={t("page.emptyDescription")}
          />
        ) : (
          <>
            <Input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.currentTarget.value)}
              aria-label={t("servers.search")}
              placeholder={t("servers.search")}
              className="max-w-80"
            />
            {servers.map((server) => (
              <ServerSection
                key={server.key}
                server={server}
                parts={parts.get(server.key) ?? []}
                searching={wanted !== ""}
                admin={admin}
                moves={moves}
              />
            ))}
            {moves.dialog}
          </>
        )}
      </div>
    </>
  );
}
