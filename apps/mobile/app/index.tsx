import { Redirect, useRouter } from "expo-router";
import { StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useT } from "../src/i18n/I18nProvider";
import { useServers } from "../src/state/query";
import { Button, Loading, Muted } from "../src/ui/components";
import { Logo } from "../src/ui/Logo";
import { routes } from "../src/ui/navigation";
import { space, usePalette } from "../src/ui/theme";

/** The last server used, or a welcome that asks for the first one. */
export default function Home() {
  const servers = useServers();
  const router = useRouter();
  const t = useT();
  const palette = usePalette();

  if (servers.isPending) {
    return <Loading />;
  }
  const latest = servers.data?.[0];
  if (latest !== undefined) {
    return <Redirect href={routes.server(latest.id)} />;
  }

  return (
    <SafeAreaView style={[styles.page, { backgroundColor: palette.bg }]}>
      <View style={styles.body}>
        <Logo size={112} />
        <Text style={[styles.title, { color: palette.ink }]} accessibilityRole="header">
          {t("welcome.title")}
        </Text>
        <Muted style={styles.lead}>{t("welcome.lead")}</Muted>
      </View>
      <Button label={t("welcome.add")} onPress={() => router.push("/add-server")} />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, padding: space.xl, justifyContent: "space-between" },
  body: { flex: 1, alignItems: "center", justifyContent: "center", gap: space.lg },
  title: { fontSize: 32, fontWeight: "700" },
  lead: { textAlign: "center", fontSize: 17, lineHeight: 24 },
});
