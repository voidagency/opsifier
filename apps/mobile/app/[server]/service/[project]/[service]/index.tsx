import type { ActionEntry } from "@opsifier/contract";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { Fragment } from "react";
import { Alert, StyleSheet, View } from "react-native";
import { actionLabel, actionTypeLabel } from "../../../../../src/i18n/action-labels";
import { useI18n } from "../../../../../src/i18n/I18nProvider";
import { elapsed, formatDuration, formatRelative } from "../../../../../src/lib/format";
import { serviceAbilities } from "../../../../../src/lib/permissions";
import { canOpenSites } from "../../../../../src/lib/sites";
import { useServer, useThrottledInvalidate, useTopic } from "../../../../../src/state/ServerContext";
import { useSystemInfo } from "../../../../../src/state/system-info";
import {
  Banner,
  Button,
  Card,
  EmptyRow,
  ErrorView,
  Loading,
  Muted,
  Pill,
  Row,
  Screen,
  Section,
  Separator,
  StatusDot,
} from "../../../../../src/ui/components";
import { describeError } from "../../../../../src/ui/describe-error";
import { routes } from "../../../../../src/ui/navigation";
import { usePullRefresh } from "../../../../../src/ui/pull-refresh";
import { space } from "../../../../../src/ui/theme";
import { actionTone, serviceTone } from "../../../../../src/ui/tones";

type Lifecycle = "deploy" | "deployNoCache" | "restart" | "stop" | "start";

/** One service: its state, what can be done to it, where it answers, and how its deployments went. */
export default function ServiceScreen() {
  const params = useLocalSearchParams<{ project: string; service: string }>();
  const project = String(params.project);
  const service = String(params.service);
  const target = { project, service };
  const { server, api, identity } = useServer();
  const { t, language } = useI18n();
  const router = useRouter();
  const queryClient = useQueryClient();

  const detailKey = [server.id, "service", project, service];
  const deploymentsKey = [server.id, "deployments", project, service];
  const detail = useQuery({
    queryKey: detailKey,
    queryFn: () => api.service(target),
    refetchInterval: (query) =>
      query.state.data?.activeAction != null || query.state.data?.status === "starting" ? 4000 : false,
  });
  const deployments = useQuery({
    queryKey: deploymentsKey,
    queryFn: () => api.deployments(target, { limit: 5 }),
  });
  const domains = useQuery({
    queryKey: [server.id, "domains", project, service],
    queryFn: () => api.domains(target),
  });
  const info = useSystemInfo();

  const refresh = useThrottledInvalidate([detailKey, deploymentsKey, [server.id, "projects"]]);
  useTopic<ActionEntry>("actions", (entry) => {
    if (entry?.projectName === project && entry.serviceName === service) {
      refresh();
    }
  });

  const act = useMutation({
    mutationFn: (kind: Lifecycle): Promise<ActionEntry> => {
      switch (kind) {
        case "deploy":
          return api.deploy(target, { force: false });
        case "deployNoCache":
          return api.deploy(target, { force: true });
        case "restart":
          return api.restart(target);
        case "stop":
          return api.stop(target);
        default:
          return api.start(target);
      }
    },
    onSuccess: (entry) => {
      queryClient.invalidateQueries({ queryKey: detailKey }).catch(() => undefined);
      router.push(routes.action(server.id, entry.id));
    },
    onError: (error) => Alert.alert(describeError(error, t)),
  });
  const pull = usePullRefresh(() =>
    Promise.all([detail.refetch(), deployments.refetch(), domains.refetch()]),
  );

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

  const data = detail.data;
  const abilities = serviceAbilities(identity, project);
  // On a simulated panel nothing runs, so the service's addresses lead nowhere.
  const openSites = canOpenSites(info);
  const busy = data.activeAction !== null || act.isPending;
  // As in the web interface: a service never deployed has nothing to restart, stop or start.
  const deployed = data.status !== "undeployed";
  const stopped = data.status === "stopped" || data.stopped;
  const showRestart = abilities.restart && deployed && !stopped;
  const showStart = abilities.start && deployed && stopped;
  const showStop = abilities.stop && deployed && !stopped;
  const actionsFooter =
    !deployed && (abilities.restart || abilities.stop)
      ? t("service.deployFirst")
      : abilities.deploy || showRestart || showStart || showStop
        ? undefined
        : t("service.readOnly");
  // « 0 of 0 running » says nothing, and for a service never deployed the status pill already says so.
  const facts = [
    data.replicas.desired > 0 || data.replicas.running > 0
      ? t("service.replicas", { running: data.replicas.running, desired: data.replicas.desired })
      : null,
    data.lastDeployedAt === null
      ? null
      : t("projects.deployed", { when: formatRelative(data.lastDeployedAt, language) }),
  ].filter((part) => part !== null);

  const confirm = (kind: Exclude<Lifecycle, "deployNoCache">) => {
    const names = { service };
    if (kind === "deploy") {
      Alert.alert(t("service.deployTitle", names), t("service.deployBody"), [
        { text: t("common.cancel"), style: "cancel" },
        { text: t("service.deployNoCache"), onPress: () => act.mutate("deployNoCache") },
        { text: t("service.deploy"), style: "default", onPress: () => act.mutate("deploy") },
      ]);
      return;
    }
    Alert.alert(t(`service.${kind}Title`, names), t(`service.${kind}Body`), [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: t(`service.${kind}`),
        style: kind === "stop" ? "destructive" : "default",
        onPress: () => act.mutate(kind),
      },
    ]);
  };

  return (
    <Screen refreshing={pull.refreshing} onRefresh={pull.onRefresh}>
      <Stack.Screen options={{ title: service }} />

      <Card style={styles.summary}>
        <Muted>{project}</Muted>
        <Pill label={t(`serviceStatus.${data.status}`)} tone={serviceTone(data.status)} />
        {facts.length === 0 ? null : <Muted>{facts.join(" · ")}</Muted>}
        {data.answering === null ? null : (
          <Muted>{data.answering ? t("service.answering") : t("service.notAnswering")}</Muted>
        )}
      </Card>

      {data.runtimeUncertain === null ? null : (
        <Banner tone="bad" text={t(`service.uncertain.${data.runtimeUncertain}`)} />
      )}
      {data.pendingChanges ? <Banner tone="busy" text={t("service.pendingChanges")} /> : null}

      {data.activeAction === null ? null : (
        <Section>
          <Row
            title={t("service.inProgress", { title: actionTypeLabel(data.activeAction.type, language) })}
            left={<StatusDot tone="busy" />}
            onPress={() => router.push(routes.action(server.id, (data.activeAction as { id: string }).id))}
          />
        </Section>
      )}

      {data.primaryUrl === null || !openSites ? null : (
        <Section>
          <Row
            title={t("service.openSite")}
            subtitle={data.primaryUrl}
            onPress={() => {
              WebBrowser.openBrowserAsync(data.primaryUrl as string).catch(() => undefined);
            }}
          />
        </Section>
      )}

      <Section title={t("service.actions")} footer={actionsFooter}>
        <View style={styles.actions}>
          {abilities.deploy ? (
            <Button
              label={t("service.deploy")}
              onPress={() => confirm("deploy")}
              disabled={busy}
              loading={act.isPending}
            />
          ) : null}
          {showRestart ? (
            <Button
              label={t("service.restart")}
              onPress={() => confirm("restart")}
              variant="secondary"
              disabled={busy}
            />
          ) : null}
          {showStart ? (
            <Button
              label={t("service.start")}
              onPress={() => confirm("start")}
              variant="secondary"
              disabled={busy}
            />
          ) : null}
          {showStop ? (
            <Button
              label={t("service.stop")}
              onPress={() => confirm("stop")}
              variant="danger"
              disabled={busy}
            />
          ) : null}
        </View>
        <Separator />
        <Row
          title={t("service.logs")}
          onPress={() => router.push(routes.logs(server.id, project, service))}
        />
      </Section>

      <Section title={t("service.domains")}>
        {domains.isError ? <ErrorView error={domains.error} /> : null}
        {domains.data?.domains.length === 0 ? <EmptyRow text={t("service.noDomains")} /> : null}
        {(domains.data?.domains ?? []).map((domain, index) => {
          const url = `${domain.https ? "https" : "http"}://${domain.host}${domain.path === "/" ? "" : domain.path}`;
          return (
            <Fragment key={domain.id}>
              {index > 0 ? <Separator /> : null}
              <Row
                title={`${domain.host}${domain.path === "/" ? "" : domain.path}`}
                subtitle={domain.primary ? "★" : undefined}
                onPress={
                  openSites
                    ? () => {
                        WebBrowser.openBrowserAsync(url).catch(() => undefined);
                      }
                    : undefined
                }
              />
            </Fragment>
          );
        })}
      </Section>

      <Section title={t("service.deployments")}>
        {deployments.isError ? <ErrorView error={deployments.error} /> : null}
        {deployments.data?.items.length === 0 ? <EmptyRow text={t("service.noDeployments")} /> : null}
        {(deployments.data?.items ?? []).map((entry, index) => {
          const took = elapsed(entry.startedAt, entry.finishedAt);
          return (
            <Fragment key={entry.id}>
              {index > 0 ? <Separator /> : null}
              <Row
                title={actionLabel(entry, language)}
                subtitle={[
                  t(`actionStatus.${entry.status}`),
                  formatRelative(entry.createdAt, language),
                  took === null || entry.finishedAt === null ? null : formatDuration(took, language),
                ]
                  .filter((part) => part !== null)
                  .join(" · ")}
                left={<StatusDot tone={actionTone(entry.status)} />}
                onPress={() => router.push(routes.action(server.id, entry.id))}
              />
            </Fragment>
          );
        })}
      </Section>
    </Screen>
  );
}

const styles = StyleSheet.create({
  summary: { padding: space.lg, gap: space.sm },
  actions: { padding: space.lg, gap: space.md },
});
