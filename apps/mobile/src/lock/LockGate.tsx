import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { AppState, StyleSheet, Text, View } from "react-native";
import { useT } from "../i18n/I18nProvider";
import { readLockEnabled } from "../state/storage";
import { Button } from "../ui/components";
import { Logo } from "../ui/Logo";
import { space, usePalette } from "../ui/theme";
import { hideInAppSwitcher } from "./appSwitcher";
import { authenticate } from "./biometrics";

/** Away for longer than this, and the app asks again. */
const RELOCK_AFTER_MS = 60_000;

export const lockKey = ["lock-enabled"] as const;

/**
 * Keeps the app behind Face ID, Touch ID or the phone's biometrics when the person turned the lock on:
 * at launch, and on coming back after a minute away. While the app is in the background its content is
 * covered, so the app switcher shows no server's state; Android, which doesn't wait for the cover, is told.
 */
export function LockGate({ children }: { children: ReactNode }) {
  const t = useT();
  const palette = usePalette();
  const enabled = useQuery({
    queryKey: lockKey,
    queryFn: readLockEnabled,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const [locked, setLocked] = useState(true);
  const [covered, setCovered] = useState(false);
  const leftAt = useRef<number | null>(null);
  const asking = useRef(false);

  const unlock = useCallback(async () => {
    if (asking.current) {
      return;
    }
    asking.current = true;
    const ok = await authenticate(t("lock.prompt"), t("common.cancel"));
    asking.current = false;
    if (ok) {
      setLocked(false);
    }
  }, [t]);

  useEffect(() => {
    if (enabled.data !== undefined) {
      hideInAppSwitcher(enabled.data).catch(() => undefined);
    }
  }, [enabled.data]);

  // The lock turned off, or never on: nothing to ask.
  useEffect(() => {
    if (enabled.data === false) {
      setLocked(false);
    }
  }, [enabled.data]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: only when the lock comes into force; the button asks again after that.
  useEffect(() => {
    if (enabled.data === true && locked) {
      unlock().catch(() => undefined);
    }
  }, [enabled.data]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (enabled.data !== true) {
        return;
      }
      if (state === "active") {
        setCovered(false);
        const away = leftAt.current === null ? 0 : Date.now() - leftAt.current;
        leftAt.current = null;
        if (away >= RELOCK_AFTER_MS) {
          setLocked(true);
          unlock().catch(() => undefined);
        }
        return;
      }
      setCovered(true);
      if (state === "background" && leftAt.current === null) {
        leftAt.current = Date.now();
      }
    });
    return () => subscription.remove();
  }, [enabled.data, unlock]);

  if (enabled.isPending) {
    return <View style={{ flex: 1, backgroundColor: palette.bg }} />;
  }
  const isLocked = enabled.data === true && locked;

  const shield = (
    <View style={[StyleSheet.absoluteFill, styles.shield, { backgroundColor: palette.bg }]}>
      <Logo size={96} />
      {isLocked ? (
        <View style={styles.lockBody}>
          <Text style={[styles.title, { color: palette.ink }]}>{t("lock.title")}</Text>
          <Button label={t("lock.unlock")} onPress={() => unlock().catch(() => undefined)} />
        </View>
      ) : null}
    </View>
  );

  return (
    <View style={{ flex: 1 }}>
      {isLocked ? null : children}
      {isLocked || covered ? shield : null}
    </View>
  );
}

const styles = StyleSheet.create({
  shield: { alignItems: "center", justifyContent: "center", padding: space.xl, gap: space.xl },
  lockBody: { alignSelf: "stretch", gap: space.lg, alignItems: "stretch" },
  title: { fontSize: 20, fontWeight: "600", textAlign: "center" },
});
