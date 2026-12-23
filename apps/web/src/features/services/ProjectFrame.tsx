import { MAIN_NODE, type ServiceSummary } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link, Outlet, useParams, useRouterState } from "@tanstack/react-router";
import { PanelLeftClose, PanelLeftOpen, Plus } from "lucide-react";
import { Fragment, useLayoutEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn";
import { usePersisted } from "../../lib/usePersisted";
import { Button, Lamp, Pictogram, Tooltip } from "../../ui";
import { useServerName } from "../nodes/servers";
import { projectsQuery } from "../projects/api";
import { sectionOf, serviceSectionLink } from "./section";
import { servicePictogram, serviceState, serviceStateLabel } from "./serviceState";

/** The services of a project by the server they are on: the panel's own first, then the nodes by name. */
function byServer(services: readonly ServiceSummary[]): Array<[string, ServiceSummary[]]> {
  const servers = new Map<string, ServiceSummary[]>();
  // By name, not by state: what someone goes back and forth between has to stay where it is.
  for (const service of [...services].sort((a, b) => a.name.localeCompare(b.name))) {
    const server = service.node ?? MAIN_NODE;
    servers.set(server, [...(servers.get(server) ?? []), service]);
  }
  return [...servers].sort(([a], [b]) => (a === MAIN_NODE ? -1 : b === MAIN_NODE ? 1 : a.localeCompare(b)));
}

function ServiceItem({
  service,
  section,
  current,
  folded,
}: {
  service: ServiceSummary;
  section: string | null;
  current: boolean;
  folded: boolean;
}) {
  const { t } = useTranslation(["services", "visual", "activity", "nodes"]);
  const link = useRef<HTMLAnchorElement>(null);
  const state = serviceStateLabel(service, t);
  // On a narrow screen the list is a strip, and the one shown can be out of it.
  useLayoutEffect(() => {
    if (current) {
      link.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }, [current]);

  return (
    <li className="shrink-0">
      <Tooltip side="right" content={folded ? `${service.name}: ${state}` : ""}>
        <Link
          ref={link}
          {...serviceSectionLink(service.projectName, service.name, service.type, section)}
          aria-current={current ? "page" : undefined}
          className={cn(
            "relative flex h-7 min-w-0 items-center gap-2 rounded-sm px-2 text-sm text-muted hover:bg-wash hover:text-ink",
            current &&
              "bg-wash font-medium text-ink before:absolute before:inset-x-2 before:bottom-0 before:h-0.5 before:bg-highlight lg:before:inset-x-auto lg:before:inset-y-1 lg:before:left-0 lg:before:h-auto lg:before:w-0.5",
            folded && "lg:justify-center lg:gap-1 lg:px-0",
          )}
        >
          <Lamp state={serviceState(service)} label={state} size="sm" />
          <Pictogram name={servicePictogram(service.type)} size={16} className="shrink-0" />
          <span className={cn("truncate font-mono", folded && "lg:sr-only")}>{service.name}</span>
        </Link>
      </Tooltip>
    </li>
  );
}

/**
 * The services of the project, beside the page of one of them: another one is a click away, and opens on
 * the section being looked at. A strip above the page where there is no room for a column.
 */
function ProjectServices({ project, service }: { project: string; service: string }) {
  const { t } = useTranslation("services");
  const nameOf = useServerName();
  const { data } = useQuery(projectsQuery);
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const [column, setColumn] = usePersisted("opsifier.services", ["open", "folded"], "open");
  const folded = column === "folded";
  const services = data?.projects.find(({ name }) => name === project)?.services;
  const servers = useMemo(() => byServer(services ?? []), [services]);

  // Alone in its project, a service has nothing to switch to.
  if (services === undefined || services.length < 2) {
    return null;
  }

  return (
    <nav
      aria-label={t("siblings.label", { project })}
      data-tour="service-siblings"
      className={cn("border-b lg:shrink-0 lg:border-r lg:border-b-0", folded ? "lg:w-14" : "lg:w-46")}
    >
      <div className="lg:sticky lg:top-0 lg:max-h-[calc(100dvh-10rem)] lg:overflow-y-auto lg:p-2">
        <div className={cn("mb-1 hidden h-8 items-center gap-1 lg:flex", folded && "justify-center")}>
          {!folded && (
            <Link
              to="/projects/$project"
              params={{ project }}
              activeOptions={{ exact: true }}
              className="min-w-0 flex-1 truncate rounded-sm px-2 font-mono text-sm font-medium hover:underline hover:underline-offset-4"
            >
              {project}
            </Link>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            aria-expanded={!folded}
            aria-label={folded ? t("siblings.unfold") : t("siblings.fold")}
            tooltip={folded ? t("siblings.unfold") : t("siblings.fold")}
            onClick={() => setColumn(folded ? "open" : "folded")}
          >
            {folded ? (
              <PanelLeftOpen aria-hidden="true" className="size-4" />
            ) : (
              <PanelLeftClose aria-hidden="true" className="size-4" />
            )}
          </Button>
        </div>
        <ul className="flex gap-1 overflow-x-auto px-4 py-1 [scrollbar-width:none] md:px-6 lg:grid lg:grid-cols-[minmax(0,1fr)] lg:gap-0.5 lg:overflow-visible lg:p-0">
          {servers.map(([server, on]) => (
            <Fragment key={server}>
              {servers.length > 1 && (
                <li
                  className={cn(
                    "hidden truncate px-2 pt-2 pb-0.5 text-micro text-muted lg:block",
                    server !== MAIN_NODE && "font-mono",
                    folded && "lg:hidden",
                  )}
                >
                  {nameOf(server)}
                </li>
              )}
              {on.map((item) => (
                <ServiceItem
                  key={item.name}
                  service={item}
                  section={sectionOf(pathname)}
                  current={item.name === service}
                  folded={folded}
                />
              ))}
            </Fragment>
          ))}
        </ul>
        <Tooltip side="right" content={folded ? t("crumbs.newService") : ""}>
          <Link
            to="/projects/$project/create"
            params={{ project }}
            aria-label={t("crumbs.newService")}
            className={cn(
              "mt-1 hidden h-7 items-center gap-2 rounded-sm px-2 text-sm text-muted hover:bg-wash hover:text-ink lg:flex",
              folded && "justify-center px-0",
            )}
          >
            <Plus aria-hidden="true" className="size-4 shrink-0" />
            {!folded && <span className="truncate">{t("crumbs.newService")}</span>}
          </Link>
        </Tooltip>
      </div>
    </nav>
  );
}

/** Everything under a project's address. On the page of a service, the others of the project are beside it. */
export function ProjectFrame() {
  const { project, service } = useParams({ strict: false }) as { project: string; service?: string };
  if (service === undefined) {
    return <Outlet />;
  }
  return (
    <div className="lg:flex lg:min-h-full">
      <ProjectServices project={project} service={service} />
      {/* What was being typed about one service must never be there to save on the next. */}
      <div key={`${project}/${service}`} className="min-w-0 lg:flex-1">
        <Outlet />
      </div>
    </div>
  );
}
