import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronDown } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useRegisterCommands } from "../../app/commands";
import { cn } from "../../lib/cn";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Lamp,
  Pictogram,
  stateFromNode,
} from "../../ui";
import { useCurrentUser } from "../auth/session";
import { nodesQuery } from "./api";
import { chooseNode, useChosenNode } from "./chosen";
import { ServerLoad } from "./ServerLoad";
import { type PanelServerEntry, useServers } from "./servers";

const ALL = "all";
const REFRESH_MS = 10_000;

/** One server of the menu: its state, where it is, what it holds and how full it is. */
function ServerChoice({ server, load }: { server: PanelServerEntry; load: boolean }) {
  const { t } = useTranslation("nodes");
  const { node, name, place, closed, services } = server;
  const status = node?.status ?? "connected";
  return (
    <span className="grid min-w-0 gap-1.5">
      <span className="flex min-w-0 items-baseline gap-2">
        <Lamp
          state={stateFromNode(status)}
          size="sm"
          still
          label={t(`status.${status}`)}
          className="self-center"
        />{" "}
        {/* The spaces are for whoever hears the entry: the layout has its own. */}
        <span className={cn("max-w-3/5 shrink-0 truncate", node !== null && "font-mono")}>{name}</span>{" "}
        {place !== null && <span className="min-w-0 truncate text-xs text-muted">{place}</span>}{" "}
        <span className="ml-auto shrink-0 text-xs text-muted">{t("page.services", { count: services })}</span>
      </span>
      {closed && <span className="pl-6 text-xs text-muted">{t("closed.tag")}</span>}
      {load && status === "connected" && <ServerLoad server={server} className="pl-6" />}
    </span>
  );
}

/** Which server the pages show: all of them, or one. Not there on a panel with its own server alone. */
export function NodeSwitcher() {
  const { t } = useTranslation("nodes");
  const user = useCurrentUser();
  const servers = useServers();
  const chosen = useChosenNode();
  // On every page, so it is what keeps the state of the nodes current for all of them.
  useQuery({
    ...nodesQuery,
    refetchInterval: ({ state }) => ((state.data?.nodes.length ?? 0) > 0 ? REFRESH_MS : false),
  });
  const choices = JSON.stringify(servers.map(({ key, name, place }) => [key, name, place]));
  useRegisterCommands(
    useMemo(() => {
      const known = JSON.parse(choices) as Array<[key: string, name: string, place: string | null]>;
      return (known.length === 0 ? [] : [[null, t("all"), null] as const, ...known]).map(
        ([key, name, place]) => ({
          id: `node.${key ?? ALL}`,
          group: t("switcher.title"),
          title: name,
          pictogram: "node" as const,
          keywords: ["node", "server", "nœud", "serveur", ...(place === null ? [] : [place])],
          run: () => chooseNode(key),
        }),
      );
    }, [choices, t]),
  );
  if (servers.length === 0) {
    return null;
  }

  const current = servers.find(({ key }) => key === chosen);
  const label = current?.name ?? t("all");
  const admin = user?.role === "admin";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={t("switcher.label", { node: label })}
        data-tour="servers"
        className="flex h-8 min-w-0 shrink-0 items-center gap-1.5 rounded-sm border px-2 text-sm hover:bg-wash data-[state=open]:bg-wash"
      >
        {current === undefined || current.node === null ? (
          <Pictogram name="node" size={16} />
        ) : (
          <Lamp state={stateFromNode(current.node.status)} size="sm" still decorative />
        )}
        {/* A phone has room for the name of the one chosen, not to say that there is none. */}
        <span className={cn("max-w-20 truncate sm:max-w-40", chosen === null && "hidden sm:inline")}>
          {label}
        </span>
        <ChevronDown aria-hidden="true" className="size-3.5 text-muted" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="max-h-[70dvh] w-72 max-w-[calc(100vw-1rem)] overflow-y-auto"
      >
        <DropdownMenuLabel>{t("switcher.title")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={chosen ?? ALL}
          onValueChange={(next) => chooseNode(next === ALL ? null : next)}
        >
          <DropdownMenuRadioItem value={ALL}>{t("all")}</DropdownMenuRadioItem>
          {servers.map((server) => (
            <DropdownMenuRadioItem
              key={server.key}
              value={server.key}
              textValue={server.name}
              className="h-auto py-2"
            >
              <ServerChoice server={server} load={admin} />
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link to="/servers">
            <Pictogram name="node" size={16} />
            {t("switcher.overview")}
          </Link>
        </DropdownMenuItem>
        {admin && (
          <DropdownMenuItem asChild>
            <Link to="/settings/server/nodes">
              <Pictogram name="settings" size={16} />
              {t("switcher.manage")}
            </Link>
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
