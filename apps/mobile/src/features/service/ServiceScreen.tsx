import type { ServiceRef } from "@opsifier/client";
import { type ActionEntry, MAIN_NODE, type ServiceDetail } from "@opsifier/contract";
import { Stack, useRouter } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { actionTypeLabel } from "../../i18n/action-labels";
import { useI18n } from "../../i18n/I18nProvider";
import { formatBytes, formatPercent, formatRelative } from "../../lib/format";
import { serviceAbilities } from "../../lib/permissions";
import { canOpenSites } from "../../lib/sites";
import { useServer } from "../../state/ServerContext";
import { useSystemInfo } from "../../state/system-info";
import { useCall, useFollowAction, useMay, useServerQuery } from "../../state/use-server-query";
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
  Separator,
  StatusDot,
} from "../../ui/components";
import { copy, IconButton } from "../../ui/kit/controls";
import { Icon } from "../../ui/kit/Icon";
import { confirm, showMenu } from "../../ui/kit/menu";
import { Rows } from "../../ui/kit/Rows";
import { routes, useScreenFocused } from "../../ui/navigation";
import { usePullRefresh } from "../../ui/pull-refresh";
import { space, usePalette } from "../../ui/theme";
import { serviceTone } from "../../ui/tones";
import { MoveSheet } from "../move/MoveSheet";
import { useServers } from "../nodes/servers";
import { endedText, isOver } from "./ended";
import { serviceKey, useServiceTarget } from "./keys";
import { RemoveService, RenameService } from "./Manage";
import { Notes } from "./Notes";
import { SERVICE_PAGES, type ServicePage } from "./pages";
import { useServiceChanges } from "./use-service-changes";

type Lifecycle = "deploy" | "deployNoCache" | "restart" | "stop" | "start";

/** One service: how it is, what can be done to it, and the way to each of its pages. */
export default function ServiceScreen() {
  const target = useServiceTarget();
  const { project, service } = target;
  const { server, identity } = useServer();
  const { t, language } = useI18n();
  const router = useRouter();
  const may = useMay();
  const follow = useFollowAction();
  const info = useSystemInfo();
  const focused = useScreenFocused();
  const [open, setOpen] = useState<"rename" | "move" | "remove" | null>(null);
  useServiceChanges(target);

  const detail = useServerQuery(serviceKey("service", target), (api) => api.service(target), {
    refetchInterval: (data) => (data?.activeAction != null || data?.status === "starting" ? 4_000 : false),
  });
  const running = (detail.data?.replicas.running ?? 0) > 0;
  const metrics = useServerQuery(serviceKey("metrics", target), (api) => api.metrics(target), {
    enabled: running,
    refetchInterval: focused ? 5_000 : false,
  });
  const act = useCall(
    (api, kind: Lifecycle): Promise<ActionEntry> => {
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
    { refresh: [serviceKey("service", target)], onDone: follow },
  );
  const { servers } = useServers();
  const pull = usePullRefresh(() => Promise.all([detail.refetch(), metrics.refetch()]));

  if (detail.isPending) {
    return <Loading />;
  }
  if (detail.data === undefined) {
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
    data.replicas.desired > 0 || running
      ? t("service.replicas", { running: data.replicas.running, desired: data.replicas.desired })
      : null,
    data.lastDeployedAt === null
      ? null
      : t("projects.deployed", { when: formatRelative(data.lastDeployedAt, language) }),
    data.node == null ? null : t("pages.onNode", { node: data.node }),
  ].filter((part) => part !== null);
  const live = !running || metrics.data === undefined ? null : metrics.data;
  const figures =
    live === null
      ? []
      : [
          live.cpuPercent === null ? null : `${t("metrics.cpu")} ${formatPercent(live.cpuPercent, language)}`,
          live.memoryUsedBytes === null
            ? null
            : `${t("metrics.memory")} ${formatBytes(live.memoryUsedBytes, language)}`,
        ].filter((part) => part !== null);

  const ask = async (kind: Exclude<Lifecycle, "deployNoCache">) => {
    if (kind === "deploy") {
      // Two ways to deploy: with what the last build kept, or from nothing.
      showMenu(
        t,
        [
          { label: t("service.deploy"), icon: "rocket-outline", onPress: () => act.mutate("deploy") },
          {
            label: t("service.deployNoCache"),
            icon: "refresh-outline",
            onPress: () => act.mutate("deployNoCache"),
          },
        ],
        t("service.deployTitle", { service }),
      );
      return;
    }
    const sure = await confirm(t, {
      title: t(`service.${kind}Title`, { service }),
      body: t(`service.${kind}Body`),
      action: t(`service.${kind}`),
      destructive: kind === "stop",
    });
    if (sure) {
      act.mutate(kind);
    }
  };
  const pages = SERVICE_PAGES.filter((page) => page.types.includes(data.type) && may(page.reads, project));
  const mayManage = may("renameService", project) || may("destroyService", project);
  const mayMove = servers.length > 1 && may("moveProject", project);
  const more = () =>
    showMenu(
      t,
      [
        {
          label: t("pages.danger.copyName"),
          icon: "copy-outline",
          onPress: () => copy(`${project}/${service}`, t("common.copied")),
        },
        may("renameService", project)
          ? { label: t("pages.danger.rename"), icon: "text-outline", onPress: () => setOpen("rename") }
          : null,
        mayMove
          ? { label: t("move.button"), icon: "swap-horizontal-outline", onPress: () => setOpen("move") }
          : null,
        may("destroyService", project)
          ? {
              label: t("pages.danger.remove"),
              icon: "trash-outline",
              destructive: true,
              onPress: () => setOpen("remove"),
            }
          : null,
      ],
      service,
    );

  return (
    <Screen refreshing={pull.refreshing} onRefresh={pull.onRefresh}>
      <Stack.Screen
        options={{
          title: service,
          headerRight: mayManage
            ? () => (
                <IconButton
                  icon="ellipsis-horizontal"
                  label={t("pages.danger.menu", { service })}
                  onPress={more}
                />
              )
            : undefined,
        }}
      />

      <Card style={styles.summary}>
        <Muted>{project}</Muted>
        <Pill label={t(`serviceStatus.${data.status}`)} tone={serviceTone(data.status)} />
        {facts.length === 0 ? null : <Muted>{facts.join(" · ")}</Muted>}
        {figures.length === 0 ? null : <Muted>{figures.join(" · ")}</Muted>}
        {data.answering === null ? null : (
          <Muted>{data.answering ? t("service.answering") : t("service.notAnswering")}</Muted>
        )}
      </Card>

      {data.runtimeUncertain === null ? null : (
        <Banner tone="bad" text={t(`service.uncertain.${data.runtimeUncertain}`)} />
      )}
      {data.lastEnd == null || data.activeAction !== null ? null : (
        <Banner
          tone={isOver(data.lastEnd, data) ? "busy" : "bad"}
          text={endedText(t, language, data.lastEnd, data)}
        />
      )}
      {pages.some((page) => page.key === "maintenance") ? (
        <InMaintenance
          target={target}
          onOpen={() => router.push(routes.servicePage(server.id, project, service, "maintenance"))}
        />
      ) : null}
      {data.pendingChanges ? <Banner tone="busy" text={t("service.pendingChanges")} /> : null}

      {data.activeAction === null ? null : (
        <Section>
          <Row
            title={t("service.inProgress", { title: actionTypeLabel(data.activeAction.type, language) })}
            left={<StatusDot tone="busy" />}
            onPress={() => follow(data.activeAction as { id: string })}
          />
        </Section>
      )}

      <Section title={t("service.actions")} footer={actionsFooter}>
        <View style={styles.actions}>
          {abilities.deploy ? (
            <Button
              label={t("service.deploy")}
              onPress={() => ask("deploy")}
              disabled={busy}
              loading={act.isPending}
            />
          ) : null}
          {showRestart || showStart || showStop ? (
            <View style={styles.pair}>
              {showRestart ? (
                <View style={styles.half}>
                  <Button
                    label={t("service.restart")}
                    onPress={() => ask("restart")}
                    variant="secondary"
                    disabled={busy}
                  />
                </View>
              ) : null}
              {showStart ? (
                <View style={styles.half}>
                  <Button
                    label={t("service.start")}
                    onPress={() => ask("start")}
                    variant="secondary"
                    disabled={busy}
                  />
                </View>
              ) : null}
              {showStop ? (
                <View style={styles.half}>
                  <Button
                    label={t("service.stop")}
                    onPress={() => ask("stop")}
                    variant="danger"
                    disabled={busy}
                  />
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
        {data.primaryUrl === null || !openSites ? null : (
          <>
            <Separator />
            <PageRow
              icon="open-outline"
              title={t("service.openSite")}
              subtitle={data.primaryUrl}
              onPress={() => {
                WebBrowser.openBrowserAsync(data.primaryUrl as string).catch(() => undefined);
              }}
            />
          </>
        )}
        <Separator />
        <PageRow
          icon="reader-outline"
          title={t("service.logs")}
          onPress={() => router.push(routes.logs(server.id, project, service))}
        />
      </Section>

      <Pages title={t("pages.follow")} pages={pages.filter((page) => page.group === "follow")} />
      <Pages title={t("pages.set")} pages={pages.filter((page) => page.group === "set")} service={data} />
      <Notes target={target} notes={data.notes} hidden={data.notesHidden} />

      {open === "rename" ? (
        <RenameService target={target} running={running} onClose={() => setOpen(null)} />
      ) : null}
      {open === "move" ? (
        <MoveSheet
          project={project}
          service={service}
          from={data.node ?? MAIN_NODE}
          onClose={() => setOpen(null)}
        />
      ) : null}
      {open === "remove" ? <RemoveService target={target} onClose={() => setOpen(null)} /> : null}
    </Screen>
  );
}

/** The service runs, yet visitors are kept away from it: this is the first thing to know about it. */
function InMaintenance({ target, onOpen }: { target: ServiceRef; onOpen: () => void }) {
  const { t } = useI18n();
  const page = useServerQuery(serviceKey("maintenance", target), (api) => api.maintenance(target));
  return page.data?.enabled === true ? (
    <Banner tone="busy" text={t("pages.maintenance.active")}>
      <Button label={t("common.open")} variant="secondary" compact onPress={onOpen} />
    </Banner>
  ) : null;
}

function PageRow({
  icon,
  title,
  subtitle,
  onPress,
}: {
  icon: ServicePage["icon"];
  title: string;
  subtitle?: string;
  onPress: () => void;
}) {
  const palette = usePalette();
  return (
    <Row
      title={title}
      subtitle={subtitle}
      left={<Icon name={icon} size={20} color={palette.accent} />}
      onPress={onPress}
    />
  );
}

function Pages({
  title,
  pages,
  service,
}: {
  title: string;
  pages: readonly ServicePage[];
  service?: ServiceDetail;
}) {
  const { t } = useI18n();
  const { server } = useServer();
  const router = useRouter();
  const target = useServiceTarget();
  if (pages.length === 0) {
    return null;
  }
  const hint = (page: ServicePage): string | undefined =>
    page.key === "domains" && service?.primaryUrl != null
      ? service.primaryUrl.replace(/^https?:\/\//, "")
      : undefined;
  return (
    <Section title={title}>
      <Rows items={pages} keyOf={(page) => page.key}>
        {(page) => (
          <PageRow
            icon={page.icon}
            title={t(`pages.list.${page.key}`)}
            subtitle={hint(page)}
            onPress={() =>
              router.push(routes.servicePage(server.id, target.project, target.service, page.key))
            }
          />
        )}
      </Rows>
    </Section>
  );
}

const styles = StyleSheet.create({
  summary: { padding: space.lg, gap: space.sm },
  actions: { padding: space.lg, gap: space.md },
  pair: { flexDirection: "row", gap: space.md },
  half: { flex: 1 },
});
