import { PanelClient, panelApi } from "@opsifier/client";
import type { SessionState } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import * as Device from "expo-device";
import { useLocalSearchParams, useRouter } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Platform, StyleSheet, Text, TextInput, View } from "react-native";
import { useT } from "../src/i18n/I18nProvider";
import { parsePanelAddress } from "../src/lib/address";
import { deviceLabel, LoginError, startAppLogin, waitForApproval } from "../src/lib/login";
import { serversKey } from "../src/state/query";
import { serverStore } from "../src/state/storage";
import { Banner, Button, Card, Muted, Screen } from "../src/ui/components";
import { describeError } from "../src/ui/describe-error";
import { routes } from "../src/ui/navigation";
import { monoFont, radius, space, usePalette } from "../src/ui/theme";

/** Where the panel's approval page sends the browser back to. It carries no secret. */
const RETURN_URL = "opsifier://auth/done";

type Phase =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "starting" }
  | { kind: "waiting"; userCode: string; link: string; longSession: boolean }
  | { kind: "failed"; message: string };

async function openPanel(link: string): Promise<void> {
  try {
    await WebBrowser.openAuthSessionAsync(link, RETURN_URL);
  } catch {
    // The code is on screen, and the button opens the page again.
  }
}

function closePanel(): void {
  try {
    WebBrowser.dismissAuthSession();
  } catch {
    // Nothing open, or a platform that closes it by itself.
  }
}

/**
 * Signs the app in to a panel the way `opsifier login --web` does: the person approves this phone in
 * the panel, in a browser where they sign in with their own password and two-factor code, and the app
 * collects the session the panel then hands over. No password is ever typed into the app.
 */
export default function AddServer() {
  const params = useLocalSearchParams<{ address?: string; auto?: string }>();
  const [input, setInput] = useState(params.address ?? "");
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const abort = useRef<AbortController | null>(null);
  const router = useRouter();
  const queryClient = useQueryClient();
  const t = useT();
  const palette = usePalette();

  useEffect(() => () => abort.current?.abort(), []);

  const run = useCallback(
    async (text: string) => {
      const parsed = parsePanelAddress(text, { allowHttp: __DEV__ });
      if (!parsed.ok) {
        setPhase({ kind: "failed", message: t(`addServer.problem.${parsed.problem}`) });
        return;
      }
      const { address } = parsed;
      abort.current?.abort();
      const controller = new AbortController();
      abort.current = controller;
      const client = new PanelClient({ url: new URL(address.origin), apiKey: "" });
      const api = panelApi(client);

      try {
        setPhase({ kind: "checking" });
        let health: { status?: unknown } | undefined;
        try {
          health = await client.request<{ status?: unknown }>("GET", "/api/v1/health", { timeoutMs: 15_000 });
        } catch (error) {
          const code = (error as { code?: unknown }).code;
          setPhase({
            kind: "failed",
            message:
              code === "unreachable" || code === "timeout"
                ? describeError(error, t)
                : t("addServer.notPanel"),
          });
          return;
        }
        if (health?.status !== "ok") {
          setPhase({ kind: "failed", message: t("addServer.notPanel") });
          return;
        }
        const state = await client.request<SessionState>("GET", "/api/v1/auth/session");
        if (state.status === "needs-setup") {
          setPhase({ kind: "failed", message: t("addServer.needsSetup") });
          return;
        }

        setPhase({ kind: "starting" });
        const { started, longSession } = await startAppLogin(api, deviceLabel(Device.modelName, Platform.OS));
        const link = new URL(started.verificationPath, address.origin).toString();
        setPhase({ kind: "waiting", userCode: started.userCode, link, longSession });
        openPanel(link).catch(() => undefined);

        const session = await waitForApproval(api, started, { signal: controller.signal });
        closePanel();
        await serverStore.save(
          {
            id: address.id,
            origin: address.origin,
            host: address.host,
            email: session.user.email,
            role: session.user.role,
            expiresAt: session.expiresAt,
          },
          session.token,
        );
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: serversKey }),
          queryClient.invalidateQueries({ queryKey: ["server", address.id] }),
          queryClient.invalidateQueries({ queryKey: ["token", address.id] }),
        ]);
        if (router.canDismiss()) {
          router.dismissAll();
        }
        router.replace(routes.server(address.id));
      } catch (error) {
        if (error instanceof LoginError) {
          if (error.reason !== "cancelled") {
            closePanel();
            setPhase({
              kind: "failed",
              message: t(error.reason === "refused" ? "addServer.refused" : "addServer.expired"),
            });
          }
          return;
        }
        setPhase({ kind: "failed", message: describeError(error, t) });
      }
    },
    [queryClient, router, t],
  );

  // "Sign in again" comes here with the address filled in: no need to tap Continue as well.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, on arrival.
  useEffect(() => {
    if (params.auto === "1" && params.address !== undefined) {
      run(params.address).catch(() => undefined);
    }
  }, []);

  const cancel = () => {
    abort.current?.abort();
    closePanel();
    setPhase({ kind: "idle" });
  };

  const busy = phase.kind === "checking" || phase.kind === "starting";

  if (phase.kind === "waiting") {
    return (
      <Screen>
        <Text style={[styles.heading, { color: palette.ink }]} accessibilityRole="header">
          {t("addServer.waitingTitle")}
        </Text>
        <Muted>{t("addServer.waitingLead")}</Muted>
        <Card style={styles.codeCard}>
          <Text
            style={[styles.code, { color: palette.ink }]}
            selectable
            accessibilityLabel={phase.userCode.split("").join(" ")}
          >
            {phase.userCode}
          </Text>
        </Card>
        <View style={styles.waitingRow}>
          <ActivityIndicator color={palette.muted} />
          <Muted>{t("addServer.waiting")}</Muted>
        </View>
        {phase.longSession ? null : <Banner tone="busy" text={t("addServer.shortSession")} />}
        <Button label={t("addServer.reopen")} onPress={() => openPanel(phase.link).catch(() => undefined)} />
        <Button label={t("common.cancel")} onPress={cancel} variant="secondary" />
      </Screen>
    );
  }

  return (
    <Screen>
      <Muted>{t("addServer.lead")}</Muted>
      <View style={styles.field}>
        <Text style={[styles.label, { color: palette.ink }]} nativeID="address-label">
          {t("addServer.addressLabel")}
        </Text>
        <TextInput
          value={input}
          onChangeText={(text) => {
            setInput(text);
            if (phase.kind === "failed") {
              setPhase({ kind: "idle" });
            }
          }}
          onSubmitEditing={() => run(input).catch(() => undefined)}
          placeholder={t("addServer.addressPlaceholder")}
          placeholderTextColor={palette.off}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="url"
          keyboardType="url"
          textContentType="URL"
          returnKeyType="go"
          editable={!busy}
          accessibilityLabelledBy="address-label"
          style={[
            styles.input,
            { color: palette.ink, borderColor: palette.rule, backgroundColor: palette.raised },
          ]}
        />
      </View>
      {phase.kind === "failed" ? <Banner tone="bad" text={phase.message} /> : null}
      {busy ? (
        <View style={styles.waitingRow}>
          <ActivityIndicator color={palette.muted} />
          <Muted>{t(phase.kind === "checking" ? "addServer.checking" : "addServer.starting")}</Muted>
        </View>
      ) : null}
      <Button
        label={t("addServer.continue")}
        onPress={() => run(input).catch(() => undefined)}
        loading={busy}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  heading: { fontSize: 22, fontWeight: "700" },
  field: { gap: space.sm },
  label: { fontSize: 15, fontWeight: "600" },
  input: { minHeight: 48, borderWidth: 1, borderRadius: radius, paddingHorizontal: space.lg, fontSize: 17 },
  codeCard: { paddingVertical: space.xl, alignItems: "center" },
  code: { fontFamily: monoFont, fontSize: 34, fontWeight: "700", letterSpacing: 4 },
  waitingRow: { flexDirection: "row", alignItems: "center", gap: space.md },
});
