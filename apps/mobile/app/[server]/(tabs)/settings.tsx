import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as Application from "expo-application";
import Constants from "expo-constants";
import { useRouter } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { Fragment, useState } from "react";
import { Alert, Switch, Text } from "react-native";
import { PageRows } from "../../../src/features/server/PageRows";
import { useI18n } from "../../../src/i18n/I18nProvider";
import { formatDate } from "../../../src/lib/format";
import { links } from "../../../src/lib/links";
import { authenticate, availableLockMethod } from "../../../src/lock/biometrics";
import { lockKey } from "../../../src/lock/LockGate";
import { serversKey } from "../../../src/state/query";
import { useServer } from "../../../src/state/ServerContext";
import {
  type LanguagePreference,
  readLockEnabled,
  serverStore,
  writeLockEnabled,
} from "../../../src/state/storage";
import { Row, Screen, Section, Separator } from "../../../src/ui/components";
import { usePalette } from "../../../src/ui/theme";

const LANGUAGES: { value: LanguagePreference; label: string | null }[] = [
  { value: "system", label: null },
  { value: "en", label: "English" },
  { value: "fr", label: "Français" },
];

export default function Settings() {
  const { server, api } = useServer();
  const { t, language, preference, setPreference } = useI18n();
  const router = useRouter();
  const queryClient = useQueryClient();
  const palette = usePalette();
  const [signingOut, setSigningOut] = useState(false);

  const lockMethod = useQuery({ queryKey: ["lock-method"], queryFn: availableLockMethod, staleTime: 60_000 });
  const lockEnabled = useQuery({
    queryKey: lockKey,
    queryFn: readLockEnabled,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const methodName =
    lockMethod.data === null || lockMethod.data === undefined
      ? null
      : t(`settings.lockMethod.${lockMethod.data}`);

  const version = Application.nativeApplicationVersion ?? Constants.expoConfig?.version ?? "?";
  const build = Application.nativeBuildVersion;

  const toggleLock = async (next: boolean) => {
    // Turning the lock on or off takes the phone's owner, not just whoever holds it unlocked.
    if (!(await authenticate(t("lock.prompt"), t("common.cancel")))) {
      return;
    }
    await writeLockEnabled(next);
    queryClient.setQueryData(lockKey, next);
  };

  const signOut = () => {
    Alert.alert(t("settings.signOutTitle", { host: server.host }), t("settings.signOutBody"), [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: t("settings.signOut"),
        style: "destructive",
        onPress: async () => {
          setSigningOut(true);
          try {
            // Ends the session on the panel too, so it leaves its list of signed-in devices at once.
            await api.logout();
          } catch {
            // Offline, or the session already gone: the app forgets it all the same.
          }
          await serverStore.remove(server.id);
          await queryClient.invalidateQueries({ queryKey: serversKey });
          queryClient.removeQueries({ queryKey: [server.id] });
          if (router.canDismiss()) {
            router.dismissAll();
          }
          router.replace("/");
        },
      },
    ]);
  };

  const open = (url: string) => {
    WebBrowser.openBrowserAsync(url).catch(() => undefined);
  };

  return (
    <Screen>
      <Section
        title={t("settings.server")}
        footer={t("settings.sessionUntil", { date: formatDate(server.expiresAt, language) })}
      >
        <Row title={server.host} subtitle={t("settings.address")} chevron={false} />
        <Separator />
        <Row
          title={server.email}
          subtitle={
            server.role === "admin" || server.role === "member"
              ? t(`settings.role.${server.role}`)
              : server.role
          }
          chevron={false}
        />
        <Separator />
        <Row
          title={t("settings.signOut")}
          tone="bad"
          chevron={false}
          onPress={signingOut ? undefined : signOut}
        />
      </Section>

      <PageRows on="settings" title={t("panel.manage")} />

      <Section title={t("settings.servers")}>
        <Row title={t("settings.switch")} onPress={() => router.push("/servers")} />
        <Separator />
        <Row title={t("settings.add")} onPress={() => router.push("/add-server")} />
      </Section>

      <Section title={t("settings.language")}>
        {LANGUAGES.map((entry, index) => (
          <Fragment key={entry.value}>
            {index > 0 ? <Separator /> : null}
            <Row
              title={entry.label ?? t("settings.languageSystem")}
              chevron={false}
              right={
                preference === entry.value ? (
                  <Text style={{ color: palette.accent, fontSize: 17 }}>✓</Text>
                ) : undefined
              }
              onPress={() => setPreference(entry.value)}
              accessibilityLabel={entry.label ?? t("settings.languageSystem")}
            />
          </Fragment>
        ))}
      </Section>

      {methodName === null ? null : (
        <Section title={t("settings.app")} footer={t("settings.lockHint", { method: methodName })}>
          <Row
            title={t("settings.lock", { method: methodName })}
            chevron={false}
            right={
              <Switch
                value={lockEnabled.data === true}
                onValueChange={(next) => {
                  toggleLock(next).catch(() => undefined);
                }}
                accessibilityLabel={t("settings.lock", { method: methodName })}
              />
            }
          />
        </Section>
      )}

      <Section
        title={t("settings.about")}
        footer={t("settings.version", { version: build === null ? version : `${version} (${build})` })}
      >
        <Row title={t("settings.privacy")} onPress={() => open(links.privacy[language])} />
        <Separator />
        <Row title={t("settings.support")} onPress={() => open(links.support[language])} />
        <Separator />
        <Row title={t("settings.source")} onPress={() => open(links.source)} />
      </Section>
    </Screen>
  );
}
