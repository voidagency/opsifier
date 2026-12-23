import type { SystemMetrics } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn";
import { formatBytes, formatDateTime, formatPercent, formatRelativeTime } from "../../lib/format";
import { GaugeBar, Lamp, Skeleton, stateFromNode, Tooltip, type VisualState } from "../../ui";
import { useCurrentUser } from "../auth/session";
import { chooseNode, useChosenNode } from "../nodes/chosen";
import { type PanelServerEntry, useServers } from "../nodes/servers";
import { systemMetricsQuery } from "./api";
import { MetricsSettingsButton } from "./MetricsSettingsDialog";
import { refreshInterval, useMetricsPreferences } from "./preferences";
import { SystemGauges } from "./SystemGauges";

/** Spans the readings of a row that has none to show. */
const NOTE = "col-span-2 text-sm text-muted lg:col-span-4";
/** Holds what `useServerReadings` gives: two readings to a line on a phone, all of them on a wide screen. */
export const READINGS_GRID = "grid grid-cols-2 gap-x-6 gap-y-3 lg:grid-cols-[repeat(3,minmax(0,1.3fr))_9rem]";

function Reading({
  title,
  server,
  percent,
  detail,
}: {
  title: string;
  server: string;
  percent: number | null;
  detail: ReactNode;
}) {
  const { t } = useTranslation("monitor");
  return (
    <div className="grid min-w-0 content-start gap-1">
      <span className="text-xs text-muted">{title}</span>
      <GaugeBar
        value={percent}
        label={t("servers.reading", { reading: title, server })}
        display={formatPercent(percent)}
      />
      <span className="truncate font-mono text-xs text-muted">{detail}</span>
    </div>
  );
}

const share = (used: number | null, total: number | null): string | null =>
  used === null || total === null ? null : `${formatBytes(used)} / ${formatBytes(total)}`;

function Readings({ server, current }: { server: string; current: SystemMetrics }) {
  const { t } = useTranslation("monitor");
  const { cpu, memory, disk, network } = current;
  const flow = (bytes: number | null) => (bytes === null ? t("gauges.noData") : `${formatBytes(bytes)}/s`);
  return (
    <>
      <Reading
        title={t("gauges.cpu")}
        server={server}
        percent={cpu.percent}
        detail={cpu.cores === null ? t("gauges.noData") : t("gauges.cores", { count: cpu.cores })}
      />
      <Reading
        title={t("gauges.memory")}
        server={server}
        percent={memory.percent}
        detail={share(memory.usedBytes, memory.totalBytes) ?? t("gauges.noData")}
      />
      <Reading
        title={t("gauges.disk")}
        server={server}
        percent={disk.percent}
        detail={share(disk.usedBytes, disk.totalBytes) ?? t("gauges.noData")}
      />
      <div className="grid min-w-0 content-start gap-1" title={t("gauges.networkScope")}>
        <span className="text-xs text-muted">{t("gauges.network")}</span>
        {(
          [
            ["in", ArrowDown, network.rxBytesPerSecond],
            ["out", ArrowUp, network.txBytesPerSecond],
          ] as const
        ).map(([way, Arrow, bytes]) => (
          <span key={way} className="flex min-w-0 items-center gap-1 font-mono text-xs">
            <Arrow role="img" aria-label={t(`gauges.${way}`)} className="size-3 shrink-0 text-muted" />
            <span className="truncate">{flow(bytes)}</span>
          </span>
        ))}
      </div>
    </>
  );
}

export interface ServerReadings {
  state: VisualState;
  /** The state in words. */
  said: string;
  /** Whether something is wrong with it, which its lamp alone would leave to be guessed. */
  wrong: boolean;
  readings: ReactNode;
}

/** How one server is doing. Each asks for its own readings, so a slow one holds no other back. */
export function useServerReadings({ node, name }: PanelServerEntry): ServerReadings {
  const { t, i18n } = useTranslation(["monitor", "nodes"]);
  const [preferences] = useMetricsPreferences();
  const away = node !== null && node.status !== "connected";
  const current = useQuery({
    ...systemMetricsQuery(node?.name ?? null, refreshInterval(preferences.refresh)),
    enabled: !away,
  });

  const docker = current.data?.docker;
  const dockerAway = docker !== undefined && !docker.available;
  const state: VisualState = away ? stateFromNode(node.status) : dockerAway ? "failed" : "running";
  const said = away
    ? t(`nodes:status.${node.status}`)
    : !dockerAway
      ? t("nodes:status.connected")
      : docker.lastSeenAt === null
        ? t("gauges.dockerAway")
        : t("gauges.dockerAwaySince", { when: formatDateTime(docker.lastSeenAt, i18n.language) });

  return {
    state,
    said,
    wrong: away || dockerAway,
    readings: away ? (
      <p className={NOTE}>
        {node.lastSeenAt === null
          ? t("nodes:page.neverSeen")
          : t("nodes:page.lastSeen", { when: formatRelativeTime(node.lastSeenAt, i18n.language) })}
      </p>
    ) : current.data !== undefined && !current.isError ? (
      <Readings server={name} current={current.data} />
    ) : current.isError ? (
      <p className={NOTE}>{t("gauges.unavailable")}</p>
    ) : (
      [0, 1, 2, 3].map((key) => <Skeleton key={key} className="h-12" />)
    ),
  };
}

/** One server on one line. */
function ServerRow({ server }: { server: PanelServerEntry }) {
  const { t } = useTranslation("monitor");
  const { key, node, name, place } = server;
  const { state, said, wrong, readings } = useServerReadings(server);

  return (
    <li className="grid grid-cols-2 gap-x-6 gap-y-3 border-b px-4 py-3 last:border-b-0 lg:grid-cols-[minmax(10rem,1fr)_repeat(3,minmax(0,1.3fr))_9rem]">
      <div className="col-span-2 grid min-w-0 content-start gap-0.5 lg:col-span-1">
        <div className="flex min-w-0 items-center gap-2">
          <Lamp state={state} size="sm" still label={said} />
          <Tooltip content={t("servers.only", { server: name })}>
            <button
              type="button"
              className={cn(
                "min-w-0 truncate text-sm font-medium hover:underline hover:underline-offset-4",
                node !== null && "font-mono",
              )}
              onClick={() => chooseNode(key)}
            >
              {name}
            </button>
          </Tooltip>
        </div>
        {place !== null && <span className="truncate pl-6 text-xs text-muted">{place}</span>}
        {wrong && <span className="pl-6 text-xs text-muted">{said}</span>}
      </div>
      {readings}
    </li>
  );
}

/** The readings of the home page: every server on a line of its own, or the one chosen in full. */
export function EveryServer() {
  const { t } = useTranslation("monitor");
  const user = useCurrentUser();
  const servers = useServers();
  const chosen = useChosenNode();
  if (user?.role !== "admin" || chosen !== null || servers.length === 0) {
    return <SystemGauges />;
  }
  return (
    <section aria-label={t("servers.label")} className="border-y">
      <div className="flex items-center justify-between border-b px-4 py-2">
        <h2 className="eyebrow">
          <Link to="/servers" className="hover:underline hover:underline-offset-4">
            {t("servers.title")}
          </Link>
        </h2>
        <MetricsSettingsButton />
      </div>
      <ul>
        {servers.map((server) => (
          <ServerRow key={server.key} server={server} />
        ))}
      </ul>
    </section>
  );
}
