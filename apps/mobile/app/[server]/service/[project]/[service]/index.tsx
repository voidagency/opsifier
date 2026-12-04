import type { ActionEntry } from "@opsifier/contract";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { Fragment } from "react";
import { Alert, StyleSheet, View } from "react-native";
import { useI18n } from "../../../../../src/i18n/I18nProvider";
import { elapsed, formatDuration, formatRelative } from "../../../../../src/lib/format";
import { serviceAbilities } from "../../../../../src/lib/permissions";
import { useServer, useThrottledInvalidate, useTopic } from "../../../../../src/state/ServerContext";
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

  if (detail.isPending) {
    return <Loading />;
  }
  if (detail.isError) {
    return (
      <Screen onRefresh={() => detail.refetch()}>
        <ErrorView error={detail.error} onRetry={() => detail.refetch()} />
      </Screen>
    );
  }

  const data = detail.data;
  const abilities = serviceAbilities(identity, project);
  const busy = data.activeAction !== null || act.isPending;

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

  const anyAction =
    abilities.deploy || abilities.restart || (data.stopped ? abilities.start : abilities.stop);

  return (
    <Screen
      refreshing={detail.isRefetching}
      onRefresh={() => {
        detail.refetch().catch(() => undefined);
        deployments.refetch().catch(() => undefined);
        domains.refetch().catch(() => undefined);
      }}
    >
      <Stack.Screen options={{ title: service }} />

      <Card style={styles.summary}>
        <Muted>{project}</Muted>
        <Pill label={t(`serviceStatus.${data.status}`)} tone={serviceTone(data.status)} />
        <Muted>
          {[
            t("service.replicas", { running: data.replicas.running, desired: data.replicas.desired }),
            data.lastDeployedAt === null
              ? t("projects.neverDeployed")
              : t("projects.deployed", { when: formatRelative(data.lastDeployedAt, language) }),
          ].join(" · ")}
        </Muted>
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
            title={t("service.inProgress", { title: data.activeAction.type })}
            left={<StatusDot tone="busy" />}
            onPress={() => router.push(routes.action(server.id, (data.activeAction as { id: string }).id))}
          />
        </Section>
      )}

      {data.primaryUrl === null ? null : (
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

      <Section title={t("service.actions")} footer={anyAction ? undefined : t("service.readOnly")}>
        <View style={styles.actions}>
          {abilities.deploy ? (
            <Button
              label={t("service.deploy")}
              onPress={() => confirm("deploy")}
              disabled={busy}
              loading={act.isPending}
            />
          ) : null}
          {abilities.restart && !data.stopped ? (
            <Button
              label={t("service.restart")}
              onPress={() => confirm("restart")}
              variant="secondary"
              disabled={busy}
            />
          ) : null}
          {data.stopped
            ? abilities.start && (
                <Button
                  label={t("service.start")}
                  onPress={() => confirm("start")}
                  variant="secondary"
                  disabled={busy}
                />
              )
            : abilities.stop && (
                <Button
                  label={t("service.stop")}
                  onPress={() => confirm("stop")}
                  variant="danger"
                  disabled={busy}
                />
              )}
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
                onPress={() => {
                  WebBrowser.openBrowserAsync(url).catch(() => undefined);
                }}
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
                title={entry.title}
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
