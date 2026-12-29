import { QueryClientProvider } from "@tanstack/react-query";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect } from "react";
import { I18nProvider, useT } from "../src/i18n/I18nProvider";
import { LockGate } from "../src/lock/LockGate";
import { forgetAllCopies } from "../src/state/copies";
import { queryClient } from "../src/state/query";
import { MenuHost } from "../src/ui/kit/menu";
import { ToastHost } from "../src/ui/kit/toast";
import { useStackOptions } from "../src/ui/navigation";

export default function RootLayout() {
  useEffect(forgetAllCopies, []);
  return (
    <QueryClientProvider client={queryClient}>
      <I18nProvider>
        <StatusBar style="auto" />
        <LockGate>
          <RootStack />
          <MenuHost />
          <ToastHost />
        </LockGate>
      </I18nProvider>
    </QueryClientProvider>
  );
}

function RootStack() {
  const t = useT();
  const options = useStackOptions();
  return (
    <Stack screenOptions={options}>
      <Stack.Screen name="index" options={{ headerShown: false }} />
      <Stack.Screen name="add-server" options={{ title: t("addServer.title"), presentation: "modal" }} />
      <Stack.Screen name="servers" options={{ title: t("servers.title") }} />
      <Stack.Screen name="[server]" options={{ headerShown: false }} />
      <Stack.Screen name="auth/done" options={{ headerShown: false, animation: "none" }} />
      <Stack.Screen name="+not-found" options={{ headerShown: false }} />
    </Stack>
  );
}
