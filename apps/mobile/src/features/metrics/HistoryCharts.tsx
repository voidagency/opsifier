import type { MetricsHistory, MetricsRange } from "@opsifier/contract";
import { metricsDurationMs } from "@opsifier/contract";
import { StyleSheet } from "react-native";
import { useI18n } from "../../i18n/I18nProvider";
import { formatBytes, formatPercent } from "../../lib/format";
import { Card, Muted } from "../../ui/components";
import { Chips } from "../../ui/kit/controls";
import { LineChart } from "../../ui/kit/LineChart";
import { space } from "../../ui/theme";

/** How far apart the points of a range are: a phone's width shows no more than a few hundred. */
export const stepOf = (range: MetricsRange) =>
  (({ "4h": "1m", "12h": "5m", "24h": "5m", "48h": "15m", "7d": "1h" }) as const)[range];

export function RangeChips({
  value,
  onChange,
}: {
  value: MetricsRange;
  onChange: (range: MetricsRange) => void;
}) {
  const { t } = useI18n();
  return (
    <Chips
      options={(["4h", "24h", "48h", "7d"] as const).map((range) => ({
        value: range,
        label: t(`metrics.ranges.${range}`),
      }))}
      value={value}
      onChange={onChange}
    />
  );
}

/** What was measured over a range, one curve to a measure. A stretch nobody measured stays empty. */
export function HistoryCharts({ history, disk = false }: { history: MetricsHistory; disk?: boolean }) {
  const { t, language } = useI18n();
  const last = history.points.at(-1);
  const to = last === undefined ? Date.now() : Date.parse(last.at);
  const from = to - metricsDurationMs(history.range);
  const read = (value: (point: MetricsHistory["points"][number]) => number | null) =>
    history.points.map((point) => ({ at: Date.parse(point.at), value: value(point) }));
  const bytes = (value: number) => formatBytes(value, language) ?? "–";
  const rate = (value: number) => t("metrics.perSecond", { bytes: bytes(value) });
  const total = (key: "memoryTotal" | "diskTotal") =>
    history.points.findLast((point) => point[key] !== null)?.[key] ?? undefined;
  const common = { from, to, peakLabel: t("metrics.peak") };
  if (history.points.every((point) => point.cpu === null && point.memoryUsed === null)) {
    return (
      <Card style={styles.card}>
        <Muted>{t("metrics.nothing")}</Muted>
      </Card>
    );
  }
  return (
    <>
      <Card>
        <LineChart
          {...common}
          title={t("metrics.cpu")}
          series={[{ label: t("metrics.cpu"), points: read((point) => point.cpu) }]}
          format={(value) => formatPercent(value, language) ?? "–"}
        />
      </Card>
      <Card>
        <LineChart
          {...common}
          title={t("metrics.memory")}
          series={[{ label: t("metrics.memory"), points: read((point) => point.memoryUsed) }]}
          format={bytes}
          max={total("memoryTotal")}
        />
      </Card>
      <Card>
        <LineChart
          {...common}
          title={t("metrics.network")}
          series={[
            { label: t("metrics.in"), points: read((point) => point.rx) },
            { label: t("metrics.out"), points: read((point) => point.tx) },
          ]}
          format={rate}
        />
      </Card>
      {disk ? (
        <Card>
          <LineChart
            {...common}
            title={t("metrics.disk")}
            series={[{ label: t("metrics.disk"), points: read((point) => point.diskUsed) }]}
            format={bytes}
            max={total("diskTotal")}
          />
        </Card>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({ card: { padding: space.lg } });
