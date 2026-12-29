import { useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { space, type Tone, usePalette } from "../theme";

const SHOWN_MS = 3_000;

interface Toast {
  id: number;
  text: string;
  tone: Tone;
}

let count = 0;
const listeners = new Set<(toast: Toast) => void>();

/** A few words at the bottom of the screen, which go by themselves: something is done, or copied. */
export function showToast(text: string, tone: Tone = "ok"): void {
  count += 1;
  const toast = { id: count, text, tone };
  // The last one mounted is the one on top: a sheet's, over the screen's.
  [...listeners].at(-1)?.(toast);
}

/** Where they show: once at the root, and once in each sheet, which covers the root. */
export function ToastHost() {
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const [toast, setToast] = useState<Toast | null>(null);

  useEffect(() => {
    listeners.add(setToast);
    return () => {
      listeners.delete(setToast);
    };
  }, []);
  useEffect(() => {
    if (toast === null) {
      return;
    }
    const timer = setTimeout(() => setToast(null), SHOWN_MS);
    return () => clearTimeout(timer);
  }, [toast]);

  if (toast === null) {
    return null;
  }
  return (
    <View style={[styles.place, { bottom: insets.bottom + 72 }]} pointerEvents="none">
      <View
        style={[styles.toast, { backgroundColor: toast.tone === "bad" ? palette.bad : palette.logBg }]}
        accessibilityLiveRegion="polite"
        accessibilityRole="alert"
      >
        <Text style={[styles.text, { color: toast.tone === "bad" ? palette.onBad : palette.logInk }]}>
          {toast.text}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  place: { position: "absolute", left: space.lg, right: space.lg, alignItems: "center" },
  toast: { borderRadius: 999, paddingHorizontal: space.lg, paddingVertical: space.md, maxWidth: 480 },
  text: { fontSize: 14, fontWeight: "600", textAlign: "center" },
});
