import type { MetricsRange } from "@opsifier/contract";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { formatBytes, formatDuration, formatPercent } from "../../lib/format";
import { useMay, useServerQuery } from "../../state/use-server-query";
import { Banner, Meter, Muted, Section, Separator } from "../../ui/components";
import { QueryPart } from "../../ui/kit/QueryPart";
import { PulledScreen } from "../../ui/kit/QueryScreen";
import { HistoryCharts, RangeChips, stepOf } from "../metrics/HistoryCharts";
import { useOneServer } from "./one-server";

/** In seconds. */
const DAY = 86_400;

/** What a server uses now, and used hour after hour. */
export function FiguresPage() {
  const { t, language } = useI18n();
  const may = useMay();
  const { key, on, choice } = useOneServer();
  const [range, setRange] = useState<MetricsRange>("24h");
  const now = useServerQuery([...key, "system"], (api) => on(api).system(), { refetchInterval: 10_000 });
  const overview = useServerQuery([...key, "overview"], (api) => on(api).overview(), {
    enabled: may("serverOverview"),
    refetchInterval: 60_000,
  });
  const history = useServerQuery(
    [...key, "history", range],
    (api, signal) => on(api).history({ range, step: stepOf(range) }, signal),
    { refetchInterval: 60_000 },
  );
  const used = (usedBytes: number | null, totalBytes: number | null) => {
    const [usedText, totalText] = [formatBytes(usedBytes, language), formatBytes(totalBytes, language)];
    return usedText === null || totalText === null
      ? t("overview.unavailable")
      : t("overview.usedOf", { used: usedText, total: totalText });
  };
  const uptime = overview.data?.uptimeSeconds ?? null;
  return (
    <PulledScreen queries={[now, history, overview]}>
      {choice}
      {overview.data?.docker.available === false ? (
        <Banner tone="bad" text={t("panel.figures.dockerAway")} />
      ) : null}
      {overview.data?.proxy.state === "failing" ? (
        <Banner tone="bad" text={t("panel.figures.proxyDown")} />
      ) : overview.data?.proxy.restartNeeded === true ? (
        <Banner tone="busy" text={t("panel.figures.proxyRestart")} />
      ) : null}
      <QueryPart query={now}>
        {({ cpu, memory, disk, network }) => (
          <Section
            title={t("panel.figures.now")}
            footer={
              uptime === null
                ? undefined
                : t("panel.figures.uptime", {
                    duration:
                      uptime < 2 * DAY
                        ? formatDuration(uptime * 1000, language)
                        : t("panel.figures.days", { count: Math.floor(uptime / DAY) }),
                  })
            }
          >
            <Meter
              label={t("overview.cpu")}
              percent={cpu.percent}
              detail={[
                formatPercent(cpu.percent, language) ?? t("overview.unavailable"),
                cpu.cores === null ? null : t("overview.cores", { count: cpu.cores }),
              ]
                .filter((part) => part !== null)
                .join(" · ")}
            />
            <Separator />
            <Meter
              label={t("overview.memory")}
              percent={memory.percent}
              detail={used(memory.usedBytes, memory.totalBytes)}
            />
            <Separator />
            <Meter
              label={t("overview.disk")}
              percent={disk.percent}
              detail={used(disk.usedBytes, disk.totalBytes)}
            />
            {network.rxBytesPerSecond === null || network.txBytesPerSecond === null ? null : (
              <>
                <Separator />
                <Muted style={{ padding: 14 }}>
                  {`${t("panel.figures.network")} · ${t("panel.figures.rates", {
                    down: t("metrics.perSecond", {
                      bytes: formatBytes(network.rxBytesPerSecond, language) ?? "–",
                    }),
                    up: t("metrics.perSecond", {
                      bytes: formatBytes(network.txBytesPerSecond, language) ?? "–",
                    }),
                  })}`}
                </Muted>
              </>
            )}
          </Section>
        )}
      </QueryPart>
      <RangeChips value={range} onChange={setRange} />
      <QueryPart query={history}>
        {(data) => (
          <>
            <HistoryCharts history={data} disk />
            {data.origin === "simulated" ? <Muted>{t("metrics.simulated")}</Muted> : null}
          </>
        )}
      </QueryPart>
    </PulledScreen>
  );
}
