import * as Clipboard from "expo-clipboard";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useT } from "../../i18n/I18nProvider";
import { Row } from "../components";
import { monoFont, space, usePalette } from "../theme";
import { Icon } from "./Icon";
import type { IconName } from "./menu";
import { showToast } from "./toast";

/** A button that is a picture: its label is for whoever can't see it. */
export function IconButton({
  icon,
  label,
  onPress,
  active = false,
  filled = active,
  disabled = false,
  tone,
  badge = 0,
  size = 22,
}: {
  icon: IconName;
  label: string;
  onPress: () => void;
  /** A mode that is on. */
  active?: boolean;
  /** Drawn as the main thing to press. */
  filled?: boolean;
  disabled?: boolean;
  tone?: "accent" | "bad";
  badge?: number;
  size?: number;
}) {
  const palette = usePalette();
  const color = filled
    ? palette.onAccent
    : tone === "accent"
      ? palette.accent
      : tone === "bad"
        ? palette.bad
        : palette.ink;
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      hitSlop={6}
      accessibilityRole="button"
      accessibilityLabel={badge > 0 ? `${label}, ${badge}` : label}
      accessibilityState={{ disabled, selected: active }}
      style={({ pressed }) => [
        styles.icon,
        {
          backgroundColor: filled ? palette.accent : pressed ? palette.wash : "transparent",
          opacity: disabled ? 0.35 : 1,
        },
      ]}
    >
      <Icon name={icon} size={size} color={color} />
      {badge > 0 ? (
        <View style={[styles.badge, { backgroundColor: palette.bad }]}>
          <Text style={[styles.badgeText, { color: palette.onBad }]}>{badge > 99 ? "99+" : badge}</Text>
        </View>
      ) : null}
    </Pressable>
  );
}

export interface Segment<Value extends string> {
  value: Value;
  label: string;
  badge?: number;
}

/** Two to four views of the same thing, side by side: one shows. */
export function Segmented<Value extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly Segment<Value>[];
  value: Value;
  onChange: (value: Value) => void;
}) {
  const palette = usePalette();
  return (
    <View
      style={[styles.segments, { backgroundColor: palette.wash }]}
      accessibilityRole="tablist"
      accessibilityLabel={label}
    >
      {options.map((option) => {
        const chosen = option.value === value;
        return (
          <Pressable
            key={option.value}
            onPress={() => onChange(option.value)}
            accessibilityRole="tab"
            accessibilityState={{ selected: chosen }}
            style={[
              styles.segment,
              chosen && { backgroundColor: palette.bg, borderColor: palette.rule, borderWidth: 1 },
            ]}
          >
            <Text
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.8}
              style={[
                styles.segmentText,
                { color: chosen ? palette.ink : palette.muted, fontWeight: chosen ? "700" : "500" },
              ]}
            >
              {option.label}
            </Text>
            {option.badge === undefined || option.badge === 0 ? null : (
              <View style={[styles.count, { backgroundColor: palette.bad }]}>
                <Text style={[styles.badgeText, { color: palette.onBad }]}>{option.badge}</Text>
              </View>
            )}
          </Pressable>
        );
      })}
    </View>
  );
}

export interface ChipOption<Value extends string> {
  value: Value;
  label: string;
}

/** A filter: a line of words that scrolls sideways, the one in force filled in. */
export function Chips<Value extends string>({
  options,
  value,
  onChange,
}: {
  options: readonly ChipOption<Value>[];
  value: Value;
  onChange: (value: Value) => void;
}) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={styles.chips}
    >
      {options.map((option) => (
        <Chip
          key={option.value}
          label={option.label}
          selected={option.value === value}
          onPress={() => onChange(option.value)}
        />
      ))}
    </ScrollView>
  );
}

export function Chip({
  label,
  selected = false,
  onPress,
  onRemove,
  removeLabel,
  icon,
}: {
  label: string;
  selected?: boolean;
  onPress?: () => void;
  onRemove?: () => void;
  removeLabel?: string;
  icon?: IconName;
}) {
  const palette = usePalette();
  const color = selected ? palette.onAccent : palette.ink;
  return (
    <Pressable
      onPress={onPress}
      disabled={onPress === undefined}
      accessible={onPress !== undefined}
      accessibilityRole={onPress === undefined ? undefined : "button"}
      accessibilityLabel={onPress === undefined ? undefined : label}
      accessibilityState={{ selected }}
      style={[
        styles.chip,
        {
          backgroundColor: selected ? palette.accent : palette.raised,
          borderColor: selected ? palette.accent : palette.rule,
        },
      ]}
    >
      {icon === undefined ? null : <Icon name={icon} size={15} color={palette.muted} />}
      <Text style={[styles.chipText, { color }]} numberOfLines={1}>
        {label}
      </Text>
      {onRemove === undefined ? null : (
        <Pressable
          onPress={onRemove}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel={removeLabel ?? label}
        >
          <Icon name="close-circle" size={18} color={palette.muted} />
        </Pressable>
      )}
    </Pressable>
  );
}

/** Puts a text in the phone's clipboard, and says so. Android shows on the screen what was just copied. */
export async function copy(text: string, said: string): Promise<void> {
  await Clipboard.setStringAsync(text);
  showToast(said);
}

/** The same for a password or a key, which Android then hides. */
export async function copySecret(text: string, said: string): Promise<void> {
  await Clipboard.setStringAsync(text, { android: { isSensitive: true } });
  showToast(said);
}

/** A value someone will want elsewhere: a tap copies it. */
export function CopyRow({
  title,
  value,
  shown = value,
  mono = false,
}: {
  title: string;
  value: string;
  /** What shows in place of the value. */
  shown?: string;
  mono?: boolean;
}) {
  const t = useT();
  const palette = usePalette();
  return (
    <Row
      title={title}
      subtitle={shown}
      subtitleStyle={mono ? { fontFamily: monoFont } : undefined}
      chevron={false}
      onPress={() => {
        copy(value, t("common.copied")).catch(() => undefined);
      }}
      accessibilityLabel={`${title}, ${shown}. ${t("common.copy")}`}
      right={<Icon name="copy-outline" size={18} color={palette.muted} />}
    />
  );
}

const styles = StyleSheet.create({
  icon: { width: 38, height: 38, borderRadius: 10, alignItems: "center", justifyContent: "center" },
  badge: {
    position: "absolute",
    top: 1,
    right: 1,
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    paddingHorizontal: 4,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: { fontSize: 11, fontWeight: "700" },
  segments: { flexDirection: "row", borderRadius: 10, padding: 3, gap: 3 },
  segment: {
    flex: 1,
    minHeight: 34,
    borderRadius: 8,
    paddingHorizontal: space.sm,
    flexDirection: "row",
    gap: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  segmentText: { fontSize: 14, flexShrink: 1 },
  count: {
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    paddingHorizontal: 5,
    alignItems: "center",
    justifyContent: "center",
  },
  chips: { gap: space.sm, paddingVertical: 2 },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 34,
    maxWidth: 300,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: space.md,
  },
  chipText: { fontSize: 14, fontWeight: "500", flexShrink: 1 },
});
