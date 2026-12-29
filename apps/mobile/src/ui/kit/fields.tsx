import { Fragment, type ReactNode, useState } from "react";
import {
  Platform,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  type TextInputProps,
  View,
  type ViewStyle,
} from "react-native";
import { Row, Separator } from "../components";
import { monoFont, radius, space, usePalette } from "../theme";
import { Icon } from "./Icon";

/** One value to type, with what it is, a word of help, and what is wrong with it. */
export function TextField({
  label,
  hint,
  error,
  mono = false,
  tall = false,
  style,
  ...input
}: {
  label: string;
  hint?: string;
  error?: string | null;
  /** For a command, a variable or an address: every character the same width. */
  mono?: boolean;
  /** For a text that fills its sheet: a script, a page of notes. */
  tall?: boolean;
  style?: ViewStyle;
} & Omit<TextInputProps, "style">) {
  const palette = usePalette();
  const wrong = error !== undefined && error !== null && error !== "";
  return (
    <View style={[styles.field, style]}>
      <Text style={[styles.label, { color: palette.ink }]}>{label}</Text>
      <TextInput
        placeholderTextColor={palette.off}
        autoCapitalize="none"
        autoCorrect={false}
        // Pasted in the middle of a name, a word would otherwise come with a space of its own on iOS.
        smartInsertDelete={false}
        // Quotes and dashes stay as they are typed: iOS curls them everywhere but on this keyboard.
        keyboardType={mono && Platform.OS === "ios" ? "ascii-capable" : "default"}
        accessibilityLabel={label}
        accessibilityHint={wrong ? error : hint}
        {...input}
        style={[
          styles.input,
          input.multiline === true && styles.multiline,
          tall && styles.tall,
          mono && { fontFamily: monoFont, fontSize: 14 },
          {
            color: palette.ink,
            backgroundColor: palette.raised,
            borderColor: wrong ? palette.bad : palette.rule,
          },
        ]}
      />
      {wrong ? (
        <Text style={[styles.hint, { color: palette.bad }]} accessibilityLiveRegion="polite">
          {error}
        </Text>
      ) : hint === undefined ? null : (
        <Text style={[styles.hint, { color: palette.muted }]}>{hint}</Text>
      )}
    </View>
  );
}

/** A choice between on and off, on a line of a list. */
export function SwitchRow({
  title,
  subtitle,
  value,
  onChange,
  disabled = false,
}: {
  title: string;
  subtitle?: string;
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  const palette = usePalette();
  return (
    <Row
      title={title}
      subtitle={subtitle}
      right={
        <Switch
          value={value}
          onValueChange={onChange}
          disabled={disabled}
          accessibilityLabel={title}
          trackColor={{ true: palette.ok }}
        />
      }
    />
  );
}

export interface Choice<Value> {
  value: Value;
  label: string;
  detail?: string;
}

/** One value among a few, each on its line, the one chosen ticked. */
export function ChoiceRows<Value>({
  options,
  value,
  onChange,
}: {
  options: readonly Choice<Value>[];
  value: Value;
  onChange: (value: Value) => void;
}) {
  const palette = usePalette();
  return options.map((option, index) => (
    <Fragment key={option.label}>
      {index > 0 ? <Separator /> : null}
      <Row
        title={option.label}
        subtitle={option.detail}
        onPress={() => onChange(option.value)}
        chevron={false}
        accessibilityState={{ selected: option.value === value }}
        right={
          option.value === value ? <Icon name="checkmark" size={20} color={palette.accent} /> : undefined
        }
      />
    </Fragment>
  ));
}

/** Several values among a few, each on its line, those chosen ticked. */
export function TickRows<Value>({
  options,
  values,
  onChange,
}: {
  options: readonly Choice<Value>[];
  values: readonly Value[];
  onChange: (values: Value[]) => void;
}) {
  const palette = usePalette();
  return options.map((option, index) => {
    const ticked = values.includes(option.value);
    return (
      <Fragment key={option.label}>
        {index > 0 ? <Separator /> : null}
        <Row
          title={option.label}
          subtitle={option.detail}
          chevron={false}
          accessibilityState={{ checked: ticked }}
          onPress={() =>
            onChange(ticked ? values.filter((one) => one !== option.value) : [...values, option.value])
          }
          right={
            <Icon
              name={ticked ? "checkbox" : "square-outline"}
              size={22}
              color={ticked ? palette.accent : palette.off}
            />
          }
        />
      </Fragment>
    );
  });
}

/** Words to look for, with a cross to take them away. */
export function SearchField({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}) {
  const palette = usePalette();
  return (
    <TextInput
      value={value}
      onChangeText={onChange}
      placeholder={placeholder}
      placeholderTextColor={palette.off}
      autoCapitalize="none"
      autoCorrect={false}
      smartInsertDelete={false}
      clearButtonMode="while-editing"
      returnKeyType="search"
      accessibilityLabel={placeholder}
      style={[
        styles.search,
        { color: palette.ink, backgroundColor: palette.raised, borderColor: palette.rule },
      ]}
    />
  );
}

/** A part of a screen that opens and closes: closed, it only says what it holds. */
export function Folded({
  title,
  children,
  initiallyOpen = false,
}: {
  title: string;
  children: ReactNode;
  initiallyOpen?: boolean;
}) {
  const palette = usePalette();
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <View>
      <Pressable
        onPress={() => setOpen((current) => !current)}
        accessibilityRole="button"
        accessibilityLabel={title}
        accessibilityState={{ expanded: open }}
        style={styles.folded}
      >
        <Icon name={open ? "chevron-down" : "chevron-forward"} size={16} color={palette.muted} />
        <Text style={[styles.foldedTitle, { color: palette.muted }]}>{title}</Text>
      </Pressable>
      {open ? children : null}
    </View>
  );
}

const styles = StyleSheet.create({
  field: { gap: 6 },
  label: { fontSize: 15, fontWeight: "600" },
  input: {
    minHeight: 46,
    borderWidth: 1,
    borderRadius: radius,
    paddingHorizontal: space.md,
    paddingVertical: 10,
    fontSize: 16,
  },
  multiline: { minHeight: 120, textAlignVertical: "top" },
  tall: { minHeight: 240 },
  hint: { fontSize: 13, lineHeight: 18 },
  search: { minHeight: 44, borderWidth: 1, borderRadius: radius, paddingHorizontal: space.lg, fontSize: 16 },
  folded: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 36 },
  foldedTitle: { fontSize: 14, flexShrink: 1 },
});
