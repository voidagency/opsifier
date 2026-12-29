import type { SystemMetrics } from "@opsifier/contract";
import { StyleSheet, Text, View } from "react-native";
import { useI18n } from "../../i18n/I18nProvider";
import { formatPercent } from "../../lib/format";
import { toneColor } from "../../ui/components";
import { space, type Tone, usePalette } from "../../ui/theme";

/** The three figures of a server side by side, for a page that lists several of them. */
export function ServerFigures({ metrics }: { metrics: SystemMetrics | undefined }) {
  const { t } = useI18n();
  return (
    <View style={styles.figures}>
      <Figure label={t("overview.cpu")} percent={metrics?.cpu.percent ?? null} />
      <Figure label={t("overview.memory")} percent={metrics?.memory.percent ?? null} />
      <Figure label={t("overview.disk")} percent={metrics?.disk.percent ?? null} />
    </View>
  );
}

function Figure({ label, percent }: { label: string; percent: number | null }) {
  const { language } = useI18n();
  const palette = usePalette();
  const value = percent === null ? 0 : Math.max(0, Math.min(100, percent));
  const tone: Tone = value >= 90 ? "bad" : value >= 75 ? "busy" : "ok";
  const said = formatPercent(percent, language) ?? "–";
  return (
    <View style={styles.figure} accessible accessibilityLabel={`${label}, ${said}`}>
      <Text style={[styles.value, { color: palette.ink }]}>{said}</Text>
      <Text style={[styles.label, { color: palette.muted }]} numberOfLines={1}>
        {label}
      </Text>
      <View style={[styles.track, { backgroundColor: palette.wash }]}>
        <View
          style={[
            styles.fill,
            {
              width: `${value}%`,
              backgroundColor: percent === null ? palette.off : toneColor(palette, tone),
            },
          ]}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  figures: { flexDirection: "row", gap: space.lg, paddingHorizontal: space.lg, paddingBottom: space.lg },
  figure: { flex: 1, gap: 2 },
  value: { fontSize: 17, fontWeight: "600", fontVariant: ["tabular-nums"] },
  label: { fontSize: 13 },
  track: { height: 4, borderRadius: 2, overflow: "hidden", marginTop: space.xs },
  fill: { height: 4, borderRadius: 2 },
});
