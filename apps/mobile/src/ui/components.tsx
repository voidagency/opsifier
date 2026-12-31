import type { ReactNode } from "react";
import {
  type AccessibilityState,
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  type TextStyle,
  View,
  type ViewStyle,
} from "react-native";
import { useT } from "../i18n/I18nProvider";
import { describeError } from "./describe-error";
import { type Palette, radius, space, type Tone, usePalette } from "./theme";

export function toneColor(palette: Palette, tone: Tone): string {
  return { ok: palette.ok, busy: palette.busy, bad: palette.bad, off: palette.off }[tone];
}

/** A screen that scrolls, refreshes when pulled, and leaves room for the header on iOS. */
export function Screen({
  children,
  refreshing = false,
  onRefresh,
}: {
  children: ReactNode;
  refreshing?: boolean;
  onRefresh?: () => void;
}) {
  const palette = usePalette();
  return (
    <ScrollView
      style={{ backgroundColor: palette.bg }}
      contentContainerStyle={styles.screen}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      refreshControl={
        onRefresh === undefined ? undefined : (
          <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={palette.muted} />
        )
      }
    >
      {children}
    </ScrollView>
  );
}

export function Section({
  title,
  children,
  footer,
}: {
  title?: string;
  children: ReactNode;
  footer?: string;
}) {
  const palette = usePalette();
  return (
    <View style={styles.section}>
      {title === undefined ? null : (
        <Text style={[styles.sectionTitle, { color: palette.muted }]} accessibilityRole="header">
          {title}
        </Text>
      )}
      <Card>{children}</Card>
      {footer === undefined ? null : <Text style={[styles.footer, { color: palette.muted }]}>{footer}</Text>}
    </View>
  );
}

export function Card({ children, style }: { children: ReactNode; style?: ViewStyle }) {
  const palette = usePalette();
  return (
    <View style={[styles.card, { backgroundColor: palette.raised, borderColor: palette.rule }, style]}>
      {children}
    </View>
  );
}

export function Separator() {
  const palette = usePalette();
  return (
    <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: palette.rule, marginLeft: space.lg }} />
  );
}

/** One line of a list: what it is, a detail under it, something on its right, and where a tap goes. */
export function Row({
  title,
  subtitle,
  left,
  right,
  onPress,
  tone,
  chevron = onPress !== undefined,
  accessibilityLabel,
  accessibilityState,
  subtitleStyle,
  action,
}: {
  title: string;
  subtitle?: string | null;
  left?: ReactNode;
  right?: ReactNode;
  /** A button of its own at the end of a row that opens something: beside it, or no screen reader finds it. */
  action?: ReactNode;
  onPress?: () => void;
  tone?: "bad" | "accent";
  chevron?: boolean;
  accessibilityLabel?: string;
  accessibilityState?: AccessibilityState;
  subtitleStyle?: TextStyle;
}) {
  const palette = usePalette();
  const color = tone === "bad" ? palette.bad : tone === "accent" ? palette.accent : palette.ink;
  const body = (
    <View style={styles.row}>
      {left === undefined ? null : <View style={styles.rowLeft}>{left}</View>}
      <View style={styles.rowBody}>
        <Text style={[styles.rowTitle, { color }]} numberOfLines={2}>
          {title}
        </Text>
        {subtitle === undefined || subtitle === null || subtitle === "" ? null : (
          <Text style={[styles.rowSubtitle, { color: palette.muted }, subtitleStyle]}>{subtitle}</Text>
        )}
      </View>
      {right === undefined ? null : <View style={styles.rowRight}>{right}</View>}
      {chevron ? <Text style={[styles.chevron, { color: palette.off }]}>›</Text> : null}
    </View>
  );
  if (onPress === undefined) {
    return body;
  }
  const opens = (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={accessibilityState}
      style={({ pressed }) => [
        action === undefined ? null : styles.rowBody,
        pressed ? { backgroundColor: palette.wash } : null,
      ]}
    >
      {body}
    </Pressable>
  );
  return action === undefined ? (
    opens
  ) : (
    <View style={styles.rowWithAction}>
      {opens}
      {action}
    </View>
  );
}

export function StatusDot({ tone, size = 10 }: { tone: Tone; size?: number }) {
  const palette = usePalette();
  return (
    <View
      style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: toneColor(palette, tone) }}
    />
  );
}

export function Pill({ label, tone }: { label: string; tone: Tone }) {
  const palette = usePalette();
  const color = toneColor(palette, tone);
  return (
    <View style={[styles.pill, { borderColor: color }]}>
      <StatusDot tone={tone} size={7} />
      <Text style={[styles.pillText, { color }]}>{label}</Text>
    </View>
  );
}

/** A figure out of 100, as a bar, with what it measures and its detail. */
export function Meter({ label, percent, detail }: { label: string; percent: number | null; detail: string }) {
  const palette = usePalette();
  const value = percent === null ? 0 : Math.max(0, Math.min(100, percent));
  const tone: Tone = value >= 90 ? "bad" : value >= 75 ? "busy" : "ok";
  return (
    <View style={styles.meter} accessible accessibilityLabel={`${label}, ${detail}`}>
      <View style={styles.meterHead}>
        <Text style={[styles.rowTitle, { color: palette.ink }]}>{label}</Text>
        <Text style={[styles.rowSubtitle, { color: palette.muted }]}>{detail}</Text>
      </View>
      <View style={[styles.meterTrack, { backgroundColor: palette.wash }]}>
        <View
          style={[
            styles.meterFill,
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

export function Button({
  label,
  onPress,
  variant = "primary",
  loading = false,
  disabled = false,
  compact = false,
}: {
  label: string;
  onPress: () => void;
  variant?: "primary" | "secondary" | "danger";
  loading?: boolean;
  disabled?: boolean;
  /** Smaller, for the ones that sit on a line with others. */
  compact?: boolean;
}) {
  const palette = usePalette();
  const colors: Record<string, { bg: string; fg: string; border: string }> = {
    primary: { bg: palette.accent, fg: palette.onAccent, border: palette.accent },
    secondary: { bg: "transparent", fg: palette.ink, border: palette.rule },
    danger: { bg: "transparent", fg: palette.bad, border: palette.bad },
  };
  const { bg, fg, border } = colors[variant] ?? {
    bg: palette.accent,
    fg: palette.onAccent,
    border: palette.accent,
  };
  const inactive = disabled || loading;
  return (
    <Pressable
      onPress={onPress}
      disabled={inactive}
      accessibilityRole="button"
      accessibilityState={{ disabled: inactive, busy: loading }}
      hitSlop={compact ? 6 : 0}
      style={({ pressed }) => [
        styles.button,
        compact && styles.compact,
        { backgroundColor: bg, borderColor: border, opacity: inactive ? 0.5 : pressed ? 0.8 : 1 },
      ]}
    >
      {loading ? (
        <ActivityIndicator color={fg} />
      ) : (
        <Text style={[styles.buttonText, compact && styles.compactText, { color: fg }]}>{label}</Text>
      )}
    </Pressable>
  );
}

export function Banner({ tone, text, children }: { tone: Tone; text: string; children?: ReactNode }) {
  const palette = usePalette();
  const color = toneColor(palette, tone);
  return (
    <View style={[styles.banner, { borderColor: color, backgroundColor: palette.raised }]}>
      <Text style={[styles.bannerText, { color: palette.ink }]}>{text}</Text>
      {children}
    </View>
  );
}

export function Muted({ children, style }: { children: ReactNode; style?: TextStyle }) {
  const palette = usePalette();
  return <Text style={[styles.muted, { color: palette.muted }, style]}>{children}</Text>;
}

export function Loading() {
  const palette = usePalette();
  return (
    <View style={[styles.centered, { backgroundColor: palette.bg }]}>
      <ActivityIndicator color={palette.muted} />
    </View>
  );
}

export function ErrorView({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const t = useT();
  return (
    <Banner tone="bad" text={describeError(error, t)}>
      {onRetry === undefined ? null : (
        <View style={{ marginTop: space.md }}>
          <Button label={t("common.retry")} onPress={onRetry} variant="secondary" />
        </View>
      )}
    </Banner>
  );
}

export function EmptyRow({ text }: { text: string }) {
  const palette = usePalette();
  return <Text style={[styles.empty, { color: palette.muted }]}>{text}</Text>;
}

const styles = StyleSheet.create({
  screen: { padding: space.lg, paddingBottom: space.xl * 2, gap: space.lg },
  section: { gap: space.sm },
  sectionTitle: {
    fontSize: 13,
    fontWeight: "600",
    textTransform: "uppercase",
    letterSpacing: 0.4,
    marginLeft: space.xs,
  },
  footer: { fontSize: 13, marginHorizontal: space.xs, lineHeight: 18 },
  card: { borderRadius: radius, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  row: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
    minHeight: 48,
    gap: space.md,
  },
  rowLeft: { alignItems: "center", justifyContent: "center" },
  rowWithAction: { flexDirection: "row", alignItems: "center", paddingRight: space.sm },
  rowBody: { flex: 1, gap: 2 },
  rowTitle: { fontSize: 16, fontWeight: "500" },
  rowSubtitle: { fontSize: 13, lineHeight: 18 },
  rowRight: { alignItems: "flex-end" },
  chevron: { fontSize: 22, marginLeft: space.xs },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 3,
    alignSelf: "flex-start",
  },
  pillText: { fontSize: 13, fontWeight: "600" },
  meter: { paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.sm },
  meterHead: { flexDirection: "row", justifyContent: "space-between", alignItems: "baseline", gap: space.sm },
  meterTrack: { height: 8, borderRadius: 4, overflow: "hidden" },
  meterFill: { height: 8, borderRadius: 4 },
  button: {
    minHeight: 48,
    borderRadius: radius,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: space.lg,
    // For a label that takes two lines: one that takes a single line has more room than this already.
    paddingVertical: space.sm,
  },
  buttonText: { fontSize: 16, fontWeight: "600", textAlign: "center" },
  compact: { minHeight: 36, paddingHorizontal: space.md, paddingVertical: space.xs },
  compactText: { fontSize: 14 },
  banner: {
    borderLeftWidth: 4,
    borderRadius: radius,
    padding: space.lg,
    borderWidth: StyleSheet.hairlineWidth,
    gap: space.md,
  },
  bannerText: { fontSize: 15, lineHeight: 21 },
  muted: { fontSize: 15, lineHeight: 21 },
  centered: { flex: 1, alignItems: "center", justifyContent: "center" },
  empty: { fontSize: 15, padding: space.lg },
});
