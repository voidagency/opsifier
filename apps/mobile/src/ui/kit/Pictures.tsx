import { useState } from "react";
import { Image, Modal, Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useT } from "../../i18n/I18nProvider";
import { space, usePalette } from "../theme";
import { IconButton } from "./controls";

/** Small pictures side by side: a tap shows one whole. */
export function Pictures({
  urls,
  label,
  onRemove,
  removeLabel,
}: {
  urls: readonly string[];
  label: string;
  onRemove?: (index: number) => void;
  removeLabel?: (number: number) => string;
}) {
  const palette = usePalette();
  const [shown, setShown] = useState<string | null>(null);
  if (urls.length === 0) {
    return null;
  }
  return (
    <View style={styles.row}>
      {urls.map((url, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the same picture may be there twice
        <View key={`${index}-${url.slice(-32)}`}>
          <Pressable onPress={() => setShown(url)} accessibilityRole="imagebutton" accessibilityLabel={label}>
            <Image source={{ uri: url }} style={[styles.small, { borderColor: palette.rule }]} />
          </Pressable>
          {onRemove === undefined ? null : (
            <View style={[styles.remove, { backgroundColor: palette.raised, borderColor: palette.rule }]}>
              <IconButton
                icon="close"
                size={16}
                label={removeLabel?.(index + 1) ?? label}
                onPress={() => onRemove(index)}
              />
            </View>
          )}
        </View>
      ))}
      {shown === null ? null : <Whole url={shown} label={label} onClose={() => setShown(null)} />}
    </View>
  );
}

/** One picture over the whole screen; two fingers bring it closer on iOS. */
export function Whole({ url, label, onClose }: { url: string; label: string; onClose: () => void }) {
  const t = useT();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  return (
    <Modal visible animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <View style={styles.dark}>
        <ScrollView
          maximumZoomScale={4}
          minimumZoomScale={1}
          centerContent
          contentContainerStyle={styles.center}
          showsVerticalScrollIndicator={false}
          showsHorizontalScrollIndicator={false}
        >
          <Image
            source={{ uri: url }}
            style={{ width, height }}
            resizeMode="contain"
            accessible
            accessibilityRole="image"
            accessibilityLabel={label}
          />
        </ScrollView>
        <View style={[styles.close, { top: insets.top + space.sm }]}>
          <Pressable
            onPress={onClose}
            hitSlop={12}
            accessibilityRole="button"
            accessibilityLabel={t("common.close")}
            style={styles.closeButton}
          >
            <IconButton icon="close" label={t("common.close")} onPress={onClose} active />
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  small: { width: 68, height: 68, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth },
  remove: {
    position: "absolute",
    top: -8,
    right: -8,
    width: 26,
    height: 26,
    borderRadius: 13,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  dark: { flex: 1, backgroundColor: "#000000" },
  center: { flexGrow: 1, justifyContent: "center" },
  close: { position: "absolute", right: space.lg },
  closeButton: { borderRadius: 19, overflow: "hidden" },
});
