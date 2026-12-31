import type { SystemMetrics } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { Fragment } from "react";
import { ApprovalNotice } from "../../../src/features/approvals/ApprovalRow";
import { PageRows } from "../../../src/features/server/PageRows";
import { ServersGlance } from "../../../src/features/server/ServersGlance";
import { actionLabel } from "../../../src/i18n/action-labels";
import { useI18n } from "../../../src/i18n/I18nProvider";
import { type AttentionItem, needsAttention, runningCount } from "../../../src/lib/attention";
import { formatBytes, formatPercent, formatRelative } from "../../../src/lib/format";
import { canCall } from "../../../src/lib/permissions";
import { useServer, useThrottledInvalidate, useTopic } from "../../../src/state/ServerContext";
import { useSystemInfo } from "../../../src/state/system-info";
import { useRefresh, useServerQuery } from "../../../src/state/use-server-query";
import {
  Banner,
  EmptyRow,
  ErrorView,
  Meter,
  Muted,
  Row,
  Screen,
  Section,
  Separator,
  StatusDot,
} from "../../../src/ui/components";
import { routes, useScreenFocused } from "../../../src/ui/navigation";
import { usePullRefresh } from "../../../src/ui/pull-refresh";
import { actionTone, serviceTone } from "../../../src/ui/tones";

/** The server at a glance: what needs looking at, what it has left, and what failed lately. */
export default function Overview() {
  const { server, api, client, identity } = useServer();
  const { t, language } = useI18n();
  const router = useRouter();
  const focused = useScreenFocused();
  const mayMonitor = canCall(identity, "GET", "/api/v1/monitor/system");

  const info = useSystemInfo();
  const metrics = useQuery({
    queryKey: [server.id, "metrics"],
    queryFn: () => client.request<SystemMetrics>("GET", "/api/v1/monitor/system"),
    enabled: mayMonitor,
    refetchInterval: focused ? 15_000 : false,
  });
  // One server is the common case: its three figures are then shown at length.
  const nodes = useServerQuery(["nodes"], (one) => one.nodes(), { staleTime: 60_000 }).data?.nodes ?? [];
  const projects = useQuery({ queryKey: [server.id, "projects"], queryFn: () => api.projects() });
  const failures = useQuery({
    queryKey: [server.id, "actions", "recent-failures"],
    queryFn: () => api.actions({ status: "failed", limit: 5 }),
  });

  const readAgain = useRefresh();
  const refresh = useThrottledInvalidate([
    [server.id, "projects"],
    [server.id, "actions"],
  ]);
  useTopic("actions", refresh);

  const pull = usePullRefresh(() =>
    Promise.all([
      info.refetch(),
      projects.refetch(),
      failures.refetch(),
      readAgain(["approvals"]),
      ...(mayMonitor ? [metrics.refetch()] : []),
    ]),
  );

  const attention = needsAttention(projects.data?.projects ?? []);
  const counts = runningCount(projects.data?.projects ?? []);
  const reasonLabel = (item: AttentionItem) => t(`overview.reason.${item.reason}`);
  const used = (usedBytes: number | null, totalBytes: number | null) => {
    const usedText = formatBytes(usedBytes, language);
    const totalText = formatBytes(totalBytes, language);
    return usedText === null || totalText === null
      ? t("overview.unavailable")
      : t("overview.usedOf", { used: usedText, total: totalText });
  };

  return (
    <Screen refreshing={pull.refreshing} onRefresh={pull.onRefresh}>
      {info.data?.simulated === true ? <Banner tone="busy" text={t("overview.simulated")} /> : null}
      <ApprovalNotice />

      {projects.isError ? (
        <ErrorView error={projects.error} onRetry={() => projects.refetch()} />
      ) : (
        <Section title={t("overview.services")}>
          <Row
            title={
              projects.isPending
                ? t("common.loading")
                : counts.total > 0
                  ? t("overview.running", { running: counts.running, total: counts.total })
                  : counts.services > 0
                    ? t("overview.noneRunning")
                    : t("overview.noServices")
            }
            left={<StatusDot tone={attention.length > 0 ? "bad" : counts.total > 0 ? "ok" : "off"} />}
            onPress={() => router.navigate({ pathname: "/[server]/projects", params: { server: server.id } })}
          />
        </Section>
      )}

      {projects.data === undefined ? null : (
        <Section title={t("overview.attention")}>
          {attention.length === 0 ? <EmptyRow text={t("overview.allGood")} /> : null}
          {attention.map((item, index) => (
            <Fragment key={`${item.service.projectName}/${item.service.name}`}>
              {index > 0 ? <Separator /> : null}
              <Row
                title={`${item.service.projectName} / ${item.service.name}`}
                subtitle={reasonLabel(item)}
                left={
                  <StatusDot tone={item.reason === "failing" ? "bad" : serviceTone(item.service.status)} />
                }
                onPress={() =>
                  router.push(routes.service(server.id, item.service.projectName, item.service.name))
                }
              />
            </Fragment>
          ))}
        </Section>
      )}

      {mayMonitor && nodes.length > 0 ? (
        <ServersGlance nodes={nodes} />
      ) : mayMonitor && metrics.data !== undefined ? (
        <Section title={t("overview.resources")}>
          <Meter
            label={t("overview.cpu")}
            percent={metrics.data.cpu.percent}
            detail={[
              formatPercent(metrics.data.cpu.percent, language) ?? t("overview.unavailable"),
              metrics.data.cpu.cores === null ? null : t("overview.cores", { count: metrics.data.cpu.cores }),
            ]
              .filter((part) => part !== null)
              .join(" · ")}
          />
          <Separator />
          <Meter
            label={t("overview.memory")}
            percent={metrics.data.memory.percent}
            detail={used(metrics.data.memory.usedBytes, metrics.data.memory.totalBytes)}
          />
          <Separator />
          <Meter
            label={t("overview.disk")}
            percent={metrics.data.disk.percent}
            detail={used(metrics.data.disk.usedBytes, metrics.data.disk.totalBytes)}
          />
        </Section>
      ) : null}
      {metrics.data?.docker.available === false ? (
        <Banner tone="bad" text={t("overview.dockerAway")} />
      ) : null}

      <PageRows on="home" title={t("panel.watch")} />

      {failures.data === undefined ? null : (
        <Section title={t("overview.failures")}>
          {failures.data.items.length === 0 ? <EmptyRow text={t("overview.noFailures")} /> : null}
          {failures.data.items.map((action, index) => (
            <Fragment key={action.id}>
              {index > 0 ? <Separator /> : null}
              <Row
                title={actionLabel(action, language)}
                subtitle={[
                  action.projectName === null
                    ? null
                    : [action.projectName, action.serviceName].filter((part) => part !== null).join(" / "),
                  formatRelative(action.createdAt, language),
                ]
                  .filter((part) => part !== null)
                  .join(" · ")}
                left={<StatusDot tone={actionTone(action.status)} />}
                onPress={() => router.push(routes.action(server.id, action.id))}
              />
            </Fragment>
          ))}
          <Separator />
          <Row
            title={t("overview.seeAll")}
            tone="accent"
            onPress={() => router.navigate({ pathname: "/[server]/activity", params: { server: server.id } })}
          />
        </Section>
      )}

      <Muted>
        {[
          info.data === undefined ? null : t("overview.version", { version: info.data.version }),
          t("overview.signedInAs", { email: server.email }),
        ]
          .filter((part) => part !== null)
          .join("\n")}
      </Muted>
    </Screen>
  );
}
