import { Redirect, Stack, useLocalSearchParams, useRouter } from "expo-router";
import { StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useT } from "../../src/i18n/I18nProvider";
import type { ServerRecord } from "../../src/lib/servers";
import { ServerProvider, useServerState } from "../../src/state/ServerContext";
import { Button, Loading, Muted } from "../../src/ui/components";
import { useStackOptions } from "../../src/ui/navigation";
import { space, usePalette } from "../../src/ui/theme";

export default function ServerLayout() {
  const { server: id } = useLocalSearchParams<{ server: string }>();
  const state = useServerState(String(id));
  const options = useStackOptions();
  const t = useT();

  if (state.kind === "loading") {
    return <Loading />;
  }
  if (state.kind === "missing") {
    return <Redirect href="/" />;
  }
  if (state.kind === "signed-out") {
    return <SignedOut server={state.server} />;
  }
  return (
    <ServerProvider value={state.value}>
      <Stack screenOptions={options}>
        <Stack.Screen name="(tabs)" options={{ headerShown: false, title: state.value.server.host }} />
        <Stack.Screen name="service/[project]/[service]/index" options={{ title: "" }} />
        <Stack.Screen name="service/[project]/[service]/logs" options={{ title: t("logs.title") }} />
        <Stack.Screen name="service/[project]/[service]/[page]" options={{ title: "" }} />
        <Stack.Screen name="project/[project]/index" options={{ title: "" }} />
        <Stack.Screen name="project/[project]/[page]" options={{ title: "" }} />
        <Stack.Screen name="create" options={{ title: "" }} />
        <Stack.Screen name="panel/[page]" options={{ title: "" }} />
        <Stack.Screen name="studio/[project]/[service]" options={{ title: "" }} />
        <Stack.Screen name="action/[id]" options={{ title: t("action.title") }} />
        <Stack.Screen name="approval/[id]" options={{ title: t("approvals.oneTitle") }} />
      </Stack>
    </ServerProvider>
  );
}

/** The panel turned the session down, or it was never there: sign in again, or go elsewhere. */
function SignedOut({ server }: { server: ServerRecord }) {
  const router = useRouter();
  const t = useT();
  const palette = usePalette();
  return (
    <SafeAreaView style={[styles.page, { backgroundColor: palette.bg }]}>
      <View style={styles.body}>
        <Text style={[styles.host, { color: palette.ink }]}>{server.host}</Text>
        <Muted style={styles.text}>{t("session.ended", { host: server.host })}</Muted>
      </View>
      <View style={styles.actions}>
        <Button
          label={t("session.signInAgain")}
          onPress={() =>
            router.push({ pathname: "/add-server", params: { address: server.origin, auto: "1" } })
          }
        />
        <Button
          label={t("session.otherServer")}
          onPress={() => router.push("/servers")}
          variant="secondary"
        />
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, padding: space.xl },
  body: { flex: 1, justifyContent: "center", gap: space.md },
  host: { fontSize: 24, fontWeight: "700", textAlign: "center" },
  text: { textAlign: "center" },
  actions: { gap: space.md },
});
