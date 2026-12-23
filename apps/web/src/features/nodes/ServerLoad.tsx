import { useQueries, useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn";
import { formatPercent } from "../../lib/format";
import { GaugeBar } from "../../ui";
import { useCurrentUser } from "../auth/session";
import { systemMetricsQuery } from "../monitor/api";
import { type PanelServerEntry, refusalOf } from "./servers";

const FRESH_MS = 10_000;

const loadOf = (node: string | null) => ({ ...systemMetricsQuery(node, false), staleTime: FRESH_MS });

/** How full a server is, small enough for a menu. Its readings are for the administrators. */
export function ServerLoad({ server, className }: { server: PanelServerEntry; className?: string }) {
  const { t } = useTranslation("monitor");
  const { data } = useQuery(loadOf(server.node?.name ?? null));
  const readings = (["cpu", "memory", "disk"] as const).map((what) => ({
    what,
    title: t(`gauges.${what}`),
    percent: data?.[what].percent ?? null,
  }));
  return (
    <span className={cn("block", className)}>
      <span className="sr-only">
        {readings
          .filter(({ percent }) => percent !== null)
          .map(({ title, percent }) => `${title} ${formatPercent(percent)}`)
          .join(", ")}
      </span>
      <span aria-hidden="true" className="grid grid-cols-3 gap-3 text-xs text-muted">
        {readings.map(({ what, title, percent }) => (
          <span key={what} className="grid min-w-0">
            <span className="truncate">{title}</span>
            <GaugeBar
              value={percent}
              label={title}
              display={percent === null ? "–" : `${Math.round(percent)}%`}
            />
          </span>
        ))}
      </span>
    </span>
  );
}

/** From here on a server is short of room, and another one is worth naming. */
const FULL_PERCENT = 80;
/** How much more room it takes for another one to be worth the change. */
const MORE_ROOM_PERCENT = 15;

export interface Room {
  /** The memory in use on the server chosen, once it is short of it. */
  memory: number;
  /** The one with the most memory left, when it is clearly better off. */
  better: PanelServerEntry | null;
}

/** Whether the server chosen for something new is nearly full, and which other one has room. */
export function useRoom(servers: readonly PanelServerEntry[], chosen: string, enabled: boolean): Room | null {
  const admin = useCurrentUser()?.role === "admin";
  const open = servers.filter((server) => refusalOf(server) === null);
  const readings = useQueries({
    queries: open.map(({ node }) => ({ ...loadOf(node?.name ?? null), enabled: enabled && admin })),
  });
  const usedOn = (key: string): number | null => {
    const reading = readings[open.findIndex((server) => server.key === key)]?.data;
    return reading?.memory.percent ?? null;
  };
  const memory = usedOn(chosen);
  if (memory === null || memory < FULL_PERCENT) {
    return null;
  }
  const others = open
    .map((server) => ({ server, used: usedOn(server.key) }))
    .filter((other): other is { server: PanelServerEntry; used: number } => other.used !== null)
    .filter(({ used }) => used <= memory - MORE_ROOM_PERCENT)
    .sort((a, b) => a.used - b.used);
  return { memory, better: others[0]?.server ?? null };
}
