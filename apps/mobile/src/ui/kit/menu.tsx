import { Ionicons } from "@expo/vector-icons";
import { type ComponentProps, useEffect, useState } from "react";
import { Alert, Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Translate } from "../../i18n/I18nProvider";
import { radius, space, usePalette } from "../theme";
import { showSystemMenu } from "./system-menu";

export type IconName = ComponentProps<typeof Ionicons>["name"];

export interface MenuItem {
  label: string;
  icon?: IconName;
  destructive?: boolean;
  onPress: () => void;
}

interface OpenMenu {
  title?: string;
  cancel: string;
  items: readonly MenuItem[];
}

let openHere: ((menu: OpenMenu) => void) | null = null;

/** What can be done to something, in a list from the bottom of the screen: the system's own on iOS. */
export function showMenu(t: Translate, items: readonly (MenuItem | null)[], title?: string): void {
  const menu: OpenMenu = {
    title,
    cancel: t("common.cancel"),
    items: items.filter((item) => item !== null),
  };
  if (menu.items.length === 0) {
    return;
  }
  (showSystemMenu ?? openHere)?.(menu);
}

/** Android has no such list of its own: this one, once at the root, draws it there. */
export function MenuHost() {
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  useEffect(() => {
    openHere = setMenu;
    return () => {
      openHere = null;
    };
  }, []);
  if (menu === null) {
    return null;
  }
  const close = () => setMenu(null);
  return (
    <Modal visible transparent animationType="fade" onRequestClose={close} statusBarTranslucent>
      <Pressable style={styles.shade} onPress={close} accessibilityLabel={menu.cancel}>
        <View
          style={[
            styles.panel,
            { backgroundColor: palette.bg, paddingBottom: Math.max(insets.bottom, space.md) },
          ]}
          onStartShouldSetResponder={() => true}
        >
          {menu.title === undefined ? null : (
            <Text style={[styles.title, { color: palette.muted }]}>{menu.title}</Text>
          )}
          {menu.items.map((item) => (
            <Pressable
              key={item.label}
              accessibilityRole="button"
              android_ripple={{ color: palette.wash }}
              style={styles.item}
              onPress={() => {
                close();
                item.onPress();
              }}
            >
              {item.icon === undefined ? null : (
                <Ionicons
                  name={item.icon}
                  size={21}
                  color={item.destructive === true ? palette.bad : palette.muted}
                />
              )}
              <Text style={[styles.label, { color: item.destructive === true ? palette.bad : palette.ink }]}>
                {item.label}
              </Text>
            </Pressable>
          ))}
        </View>
      </Pressable>
    </Modal>
  );
}

/** Asks before doing something that shows to others or stops something. Resolves to what was answered. */
export function confirm(
  t: Translate,
  question: { title: string; body?: string; action: string; destructive?: boolean },
): Promise<boolean> {
  return new Promise((resolve) => {
    Alert.alert(
      question.title,
      question.body,
      [
        { text: t("common.cancel"), style: "cancel", onPress: () => resolve(false) },
        {
          text: question.action,
          style: question.destructive === true ? "destructive" : "default",
          onPress: () => resolve(true),
        },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

const styles = StyleSheet.create({
  shade: { flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(10, 20, 40, 0.5)" },
  panel: { borderTopLeftRadius: radius * 1.5, borderTopRightRadius: radius * 1.5, paddingTop: space.md },
  title: { fontSize: 13, paddingHorizontal: space.lg, paddingBottom: space.sm },
  item: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.lg,
    minHeight: 52,
    paddingHorizontal: space.lg,
  },
  label: { fontSize: 16, flex: 1 },
});
