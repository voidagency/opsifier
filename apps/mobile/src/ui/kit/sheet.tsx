import { type ReactNode, useState } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useT } from "../../i18n/I18nProvider";
import { Button, Muted } from "../components";
import { radius, space, usePalette } from "../theme";
import { useKeyboardShown } from "./AboveKeyboard";
import { TextField } from "./fields";
import { Icon } from "./Icon";
import { ToastHost } from "./toast";

/** A page over the screen, for one thing to read, fill in or choose. A swipe down closes it on iOS. */
export function Sheet({
  title,
  onClose,
  children,
  footer,
  scroll = true,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** Stays in sight under what scrolls: the button that ends the task. */
  footer?: ReactNode;
  /** False for a list that scrolls by itself. */
  scroll?: boolean;
}) {
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const t = useT();
  const window = useWindowDimensions();
  const keyboard = useKeyboardShown();
  // A sheet ends at the foot of the screen but starts below its top. The keyboard is measured from the
  // top of the screen, so what lies above the sheet has to be counted.
  const [height, setHeight] = useState(0);
  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View
        style={[styles.sheet, { backgroundColor: palette.bg }]}
        onLayout={(event) => setHeight(event.nativeEvent.layout.height)}
      >
        <KeyboardAvoidingView
          behavior="padding"
          keyboardVerticalOffset={height === 0 ? 0 : Math.max(0, window.height - height)}
          style={[styles.sheet, { paddingTop: Platform.OS === "android" ? insets.top : 0 }]}
        >
          <View style={[styles.head, { borderBottomColor: palette.rule }]}>
            <Text style={[styles.title, { color: palette.ink }]} accessibilityRole="header" numberOfLines={2}>
              {title}
            </Text>
            <Pressable
              onPress={onClose}
              accessibilityRole="button"
              accessibilityLabel={t("common.close")}
              hitSlop={12}
              style={[styles.close, { backgroundColor: palette.wash }]}
            >
              <Icon name="close" size={20} color={palette.ink} />
            </Pressable>
          </View>
          {scroll ? (
            <ScrollView
              style={styles.fill}
              contentContainerStyle={styles.body}
              keyboardShouldPersistTaps="handled"
              automaticallyAdjustKeyboardInsets={false}
            >
              {children}
            </ScrollView>
          ) : (
            <View style={styles.fill}>{children}</View>
          )}
          {footer === undefined ? null : (
            <View
              style={[
                styles.foot,
                {
                  borderTopColor: palette.rule,
                  paddingBottom: keyboard ? space.md : Math.max(insets.bottom, space.md),
                },
              ]}
            >
              {footer}
            </View>
          )}
          <ToastHost />
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

/**
 * For what can't be undone: the button only answers once the name is typed as it is. The panel checks
 * the same name again.
 */
export function ConfirmByName({
  title,
  text,
  name,
  action,
  busy = false,
  onConfirm,
  onClose,
  children,
}: {
  title: string;
  text: string;
  name: string;
  action: string;
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
  children?: ReactNode;
}) {
  const t = useT();
  const [typed, setTyped] = useState("");
  return (
    <Sheet
      title={title}
      onClose={onClose}
      footer={
        <Button
          label={action}
          variant="danger"
          loading={busy}
          disabled={typed.trim() !== name}
          onPress={onConfirm}
        />
      }
    >
      <Muted>{text}</Muted>
      {children}
      <TextField label={t("common.typeName", { name })} value={typed} onChangeText={setTyped} autoFocus />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  sheet: { flex: 1 },
  head: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: { flex: 1, fontSize: 18, fontWeight: "700" },
  close: { width: 32, height: 32, borderRadius: radius * 2, alignItems: "center", justifyContent: "center" },
  fill: { flex: 1 },
  body: { padding: space.lg, gap: space.lg, paddingBottom: space.xl * 2 },
  foot: { paddingHorizontal: space.lg, paddingTop: space.md, borderTopWidth: StyleSheet.hairlineWidth },
});
