import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import Svg, { Line, Path } from "react-native-svg";
import { niceMax, type Point, pathOf, thin } from "../../lib/chart";
import { space, usePalette } from "../theme";

const HEIGHT = 96;

export interface Series {
  label: string;
  points: readonly Point[];
}

/** One measure over time: what it is now, its line, and the highest it went. */
export function LineChart({
  title,
  series,
  format,
  max,
  from,
  to,
  peakLabel,
}: {
  title: string;
  /** One or two lines that share a scale. */
  series: readonly Series[];
  format: (value: number) => string;
  /** The top of the scale; left out, what was measured decides. */
  max?: number;
  from: number;
  to: number;
  peakLabel: string;
}) {
  const palette = usePalette();
  const [width, setWidth] = useState(0);
  const colors = [palette.ok, palette.busy];
  const values = series.flatMap((one) =>
    one.points.flatMap((point) => (point.value === null ? [] : [point.value])),
  );
  const peak = values.length === 0 ? null : Math.max(...values);
  const top = max ?? niceMax(peak ?? 1);
  const now = series.map((one) => one.points.findLast((point) => point.value !== null)?.value ?? null);
  const nowText = now.map((value) => (value === null ? "–" : format(value))).join(" · ");
  return (
    <View
      style={styles.chart}
      accessible
      accessibilityLabel={`${title}, ${nowText}${peak === null ? "" : `, ${peakLabel} ${format(peak)}`}`}
    >
      <View style={styles.head}>
        <Text style={[styles.title, { color: palette.ink }]}>{title}</Text>
        <Text style={[styles.now, { color: palette.ink }]}>{nowText}</Text>
      </View>
      <View style={styles.plot} onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
        {width === 0 ? null : (
          <Svg width={width} height={HEIGHT}>
            {[0, 0.5, 1].map((part) => (
              <Line
                key={part}
                x1={0}
                x2={width}
                y1={part * (HEIGHT - 1) + 0.5}
                y2={part * (HEIGHT - 1) + 0.5}
                stroke={palette.rule}
                strokeWidth={StyleSheet.hairlineWidth}
              />
            ))}
            {series.map((one, index) => (
              <Path
                key={one.label}
                d={pathOf(thin(one.points, Math.max(40, Math.floor(width / 2))), {
                  width,
                  height: HEIGHT,
                  from,
                  to,
                  max: top,
                })}
                stroke={colors[index % colors.length]}
                strokeWidth={1.8}
                fill="none"
                strokeLinejoin="round"
              />
            ))}
          </Svg>
        )}
      </View>
      <View style={styles.head}>
        <View style={styles.legend}>
          {series.length < 2
            ? null
            : series.map((one, index) => (
                <View key={one.label} style={styles.key}>
                  <View style={[styles.dot, { backgroundColor: colors[index % colors.length] }]} />
                  <Text style={[styles.small, { color: palette.muted }]}>{one.label}</Text>
                </View>
              ))}
        </View>
        {peak === null ? null : (
          <Text style={[styles.small, { color: palette.muted }]}>{`${peakLabel} ${format(peak)}`}</Text>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  chart: { padding: space.lg, gap: space.sm },
  head: { flexDirection: "row", justifyContent: "space-between", alignItems: "baseline", gap: space.sm },
  title: { fontSize: 15, fontWeight: "600" },
  now: { fontSize: 15, fontWeight: "700", fontVariant: ["tabular-nums"] },
  plot: { height: HEIGHT },
  legend: { flexDirection: "row", gap: space.md, flexShrink: 1 },
  key: { flexDirection: "row", alignItems: "center", gap: 5 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  small: { fontSize: 12 },
});
