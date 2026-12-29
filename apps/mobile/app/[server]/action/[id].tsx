import { type ActionDetail, type ActionStreamEvent, actionTopic } from "@opsifier/contract";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { Alert, ScrollView, type ScrollViewInstance, StyleSheet, Text, View } from "react-native";
import { actionLabel, phaseLabel } from "../../../src/i18n/action-labels";
import { useI18n } from "../../../src/i18n/I18nProvider";
import { elapsed, formatDuration, formatRelative } from "../../../src/lib/format";
import { appendActionLog, tailLines } from "../../../src/lib/log-buffer";
import { canCall } from "../../../src/lib/permissions";
import { useServer, useTopic } from "../../../src/state/ServerContext";
import {
  Banner,
  Button,
  Card,
  ErrorView,
  Loading,
  Muted,
  Pill,
  Row,
  Screen,
  Section,
} from "../../../src/ui/components";
import { describeError } from "../../../src/ui/describe-error";
import { routes } from "../../../src/ui/navigation";
import { usePullRefresh } from "../../../src/ui/pull-refresh";
import { monoFont, radius, space, usePalette } from "../../../src/ui/theme";
import { actionTone, isActionFinished } from "../../../src/ui/tones";

/** A phone shows the end of a log: the lines that matter most are the last ones. */
const SHOWN_LINES = 1500;

/** One action, followed live while it runs: its steps, its log, and a way to stop it. */
export default function ActionScreen() {
  const params = useLocalSearchParams<{ id: string }>();
  const id = String(params.id);
  const { server, api, identity } = useServer();
  const { t, language } = useI18n();
  const palette = usePalette();
  const router = useRouter();
  const queryClient = useQueryClient();
  const scroll = useRef<ScrollViewInstance>(null);

  const key = [server.id, "action", id];
  const detail = useQuery({ queryKey: key, queryFn: () => api.action(id) });
  const [live, setLive] = useState<{ text: string; seq: number } | null>(null);
  const running = detail.data !== undefined && !isActionFinished(detail.data.status);

  // The fetched log is the start; the stream adds what comes after it.
  useEffect(() => {
    if (detail.data !== undefined) {
      setLive({ text: detail.data.log, seq: detail.data.logSeq });
    }
  }, [detail.data]);

  useTopic<ActionStreamEvent>(running ? actionTopic(id) : null, (event) => {
    if (event.kind === "log") {
      setLive((current) => (current === null ? current : appendActionLog(current, event)));
      return;
    }
    queryClient.setQueryData<ActionDetail>(key, (current) =>
      current === undefined ? current : { ...current, ...event.action },
    );
    if (isActionFinished(event.action.status)) {
      // Finished: the panel's own copy of the log is the complete one.
      queryClient.invalidateQueries({ queryKey: key }).catch(() => undefined);
      queryClient.invalidateQueries({ queryKey: [server.id, "projects"] }).catch(() => undefined);
    }
  });

  const cancel = useMutation({
    mutationFn: () => api.cancelAction(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key }),
    onError: (error) => Alert.alert(describeError(error, t)),
  });
  const pull = usePullRefresh(() => detail.refetch());

  if (detail.isPending) {
    return <Loading />;
  }
  if (detail.isError) {
    return (
      <Screen refreshing={pull.refreshing} onRefresh={pull.onRefresh}>
        <ErrorView error={detail.error} onRetry={() => detail.refetch()} />
      </Screen>
    );
  }

  const action = detail.data;
  const label = actionLabel(action, language);
  // The service it removed is no longer there to be opened.
  const gone = action.type === "service.destroy" && action.status === "succeeded";
  const mayCancel =
    running && canCall(identity, "POST", "/api/v1/actions/{id}/cancel", action.projectName ?? undefined);
  const took = elapsed(action.startedAt, action.finishedAt);
  const shown = tailLines(live?.text ?? action.log, SHOWN_LINES);

  const askCancel = () =>
    Alert.alert(t("action.cancelTitle", { title: label }), t("action.cancelBody"), [
      { text: t("common.close"), style: "cancel" },
      { text: t("action.cancel"), style: "destructive", onPress: () => cancel.mutate() },
    ]);

  return (
    <Screen refreshing={pull.refreshing} onRefresh={pull.onRefresh}>
      <Stack.Screen options={{ title: label }} />
      <Card style={styles.summary}>
        <Text style={[styles.title, { color: palette.ink }]}>{label}</Text>
        <Pill
          label={[
            t(`actionStatus.${action.status}`),
            running && action.phase !== null ? phaseLabel(action.phase, language) : null,
          ]
            .filter(Boolean)
            .join(" · ")}
          tone={actionTone(action.status)}
        />
        <Muted>
          {[
            action.startedAt === null
              ? t("action.queued", { when: formatRelative(action.createdAt, language) })
              : t("action.started", { when: formatRelative(action.startedAt, language) }),
            action.finishedAt === null
              ? null
              : t("action.finished", { when: formatRelative(action.finishedAt, language) }),
            took === null ? null : t("action.took", { duration: formatDuration(took, language) }),
            action.actorEmail === null ? null : t("common.by", { email: action.actorEmail }),
          ]
            .filter((part) => part !== null)
            .join("\n")}
        </Muted>
      </Card>

      {action.error === null ? null : <Banner tone="bad" text={action.error} />}

      {action.projectName !== null && action.serviceName !== null && !gone ? (
        <Section>
          <Row
            title={t("action.service", { service: action.serviceName })}
            subtitle={action.projectName}
            onPress={() =>
              router.push(
                routes.service(server.id, action.projectName as string, action.serviceName as string),
              )
            }
          />
        </Section>
      ) : null}

      {mayCancel ? (
        <Button label={t("action.cancel")} onPress={askCancel} variant="danger" loading={cancel.isPending} />
      ) : null}

      <View style={styles.logHead}>
        <Text style={[styles.logTitle, { color: palette.muted }]} accessibilityRole="header">
          {t("action.log")}
        </Text>
      </View>
      {action.logTruncated || shown.cut ? <Muted>{t("action.truncated")}</Muted> : null}
      <ScrollView
        ref={scroll}
        horizontal={false}
        style={[styles.log, { backgroundColor: palette.logBg }]}
        contentContainerStyle={styles.logContent}
        nestedScrollEnabled
        onContentSizeChange={() => {
          if (running) {
            scroll.current?.scrollToEnd({ animated: false });
          }
        }}
      >
        <Text style={[styles.logText, { color: palette.logInk }]} selectable>
          {shown.text === "" ? t("action.noLog") : shown.text}
        </Text>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  summary: { padding: space.lg, gap: space.sm },
  title: { fontSize: 18, fontWeight: "700" },
  logHead: { marginTop: space.sm },
  logTitle: { fontSize: 13, fontWeight: "600", textTransform: "uppercase", letterSpacing: 0.4 },
  log: { maxHeight: 480, borderRadius: radius },
  logContent: { padding: space.md },
  logText: { fontFamily: monoFont, fontSize: 12, lineHeight: 17 },
});
