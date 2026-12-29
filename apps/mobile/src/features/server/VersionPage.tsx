import { type PanelUpdateStatus, panelUpdateConfirm } from "@opsifier/contract";
import { useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { useI18n } from "../../i18n/I18nProvider";
import { formatMoment, formatRelative } from "../../lib/format";
import { useCall, useMay, useServerQuery } from "../../state/use-server-query";
import { Banner, Button, Muted, Row, Section, Separator, StatusDot } from "../../ui/components";
import { MarkdownView } from "../../ui/kit/MarkdownView";
import { confirm } from "../../ui/kit/menu";
import { QueryPart } from "../../ui/kit/QueryPart";
import { PulledScreen } from "../../ui/kit/QueryScreen";
import { space, usePalette } from "../../ui/theme";

/** The version the panel runs, and the one that can replace it. */
export function VersionPage() {
  const { t, language } = useI18n();
  const palette = usePalette();
  const may = useMay();
  // Set once an update is asked for: the panel goes away for a while, and is asked until it is back.
  const [awaited, setAwaited] = useState<{ version: string; since: number } | null>(null);
  const status = useServerQuery(["panel-update"], (api) => api.server.update.status(), {
    refetchInterval: (data) =>
      data?.inProgress != null || (awaited !== null && !isOver(data, awaited)) ? 2_000 : false,
  });
  const nodes = useServerQuery(["nodes"], (api) => api.nodes(), { staleTime: 60_000 });
  const check = useCall((api) => api.server.update.check(), { refresh: [["panel-update"]] });
  const apply = useCall(
    (api, version: string) => api.server.update.apply({ version, confirm: panelUpdateConfirm }),
    {
      refresh: [["panel-update"]],
      onDone: (_entry, version) => setAwaited({ version, since: Date.now() }),
    },
  );
  const others = nodes.data?.nodes.length ?? 0;
  const ask = async (data: PanelUpdateStatus, version: string) => {
    const sure = await confirm(t, {
      title: t("panel.version.title", { version }),
      body: [
        t("panel.version.body", { current: data.activeVersion }),
        t("panel.version.safety"),
        others === 0 ? null : t("panel.version.nodes", { count: others }),
      ]
        .filter((part) => part !== null)
        .join("\n\n"),
      action: t("panel.version.update", { version }),
    });
    if (sure) {
      apply.mutate(version);
    }
  };
  return (
    <PulledScreen queries={[status]}>
      <QueryPart query={status}>
        {(data) => {
          const { latest, inProgress, last } = data;
          const waiting = awaited !== null && !isOver(data, awaited);
          const available = data.updateAvailable && latest !== null && inProgress === null && !waiting;
          return (
            <>
              <Section>
                <Row
                  title={t("panel.version.running")}
                  right={<Muted>{data.activeVersion}</Muted>}
                  left={<StatusDot tone={available ? "busy" : "ok"} />}
                />
                <Separator />
                <Row
                  title={t("panel.version.checked")}
                  right={
                    <Muted>
                      {data.checkedAt === null
                        ? t("panel.version.neverChecked")
                        : formatRelative(data.checkedAt, language)}
                    </Muted>
                  }
                />
                {last === null ? null : (
                  <>
                    <Separator />
                    <Row
                      title={t("panel.version.last")}
                      subtitle={[
                        t(`panel.version.outcome.${last.result}`, {
                          from: last.fromVersion,
                          to: last.toVersion,
                        }),
                        last.finishedAt === null ? null : formatMoment(last.finishedAt, language),
                        last.message,
                      ]
                        .filter((part) => part !== null)
                        .join("\n")}
                    />
                  </>
                )}
              </Section>
              {data.checkError === null ? null : (
                <Banner tone="bad" text={t("panel.version.checkFailed", { reason: data.checkError })} />
              )}
              {inProgress !== null || waiting ? (
                <Banner
                  tone="busy"
                  text={
                    status.isError
                      ? t("panel.version.away")
                      : t(`panel.version.${inProgress?.state ?? "applying"}`, {
                          version: inProgress?.toVersion ?? awaited?.version ?? "",
                        })
                  }
                >
                  <View style={{ alignItems: "flex-start", paddingTop: space.xs }}>
                    <ActivityIndicator color={palette.muted} />
                  </View>
                </Banner>
              ) : null}
              {available ? (
                <>
                  <Banner tone="busy" text={t("panel.version.available", { version: latest.version })} />
                  {data.managed && may("applyPanelUpdate") ? (
                    <Button
                      label={t("panel.version.update", { version: latest.version })}
                      loading={apply.isPending}
                      onPress={() => {
                        ask(data, latest.version).catch(() => undefined);
                      }}
                    />
                  ) : null}
                  {latest.notes.trim() === "" ? null : (
                    <Section title={t("panel.version.notes")}>
                      <View style={{ padding: space.lg }}>
                        <MarkdownView text={latest.notes} />
                      </View>
                    </Section>
                  )}
                  {latest.migrations.length === 0 ? null : <Muted>{t("panel.version.migrations")}</Muted>}
                </>
              ) : inProgress === null && !waiting && data.checkedAt !== null ? (
                <Muted>{t("panel.version.upToDate")}</Muted>
              ) : null}
              {data.managed ? null : <Muted>{t("panel.version.unmanaged")}</Muted>}
              {may("checkPanelUpdate") && inProgress === null && !waiting ? (
                <Button
                  label={t("panel.version.check")}
                  variant="secondary"
                  loading={check.isPending}
                  onPress={() => check.mutate(undefined)}
                />
              ) : null}
              {data.rollback === null ? null : <Muted>{t("panel.version.web")}</Muted>}
            </>
          );
        }}
      </QueryPart>
    </PulledScreen>
  );
}

/** Whether an update asked for is over: the panel runs that version for good, or says it gave up. */
function isOver(data: PanelUpdateStatus | undefined, awaited: { version: string; since: number }): boolean {
  if (data === undefined || data.inProgress !== null) {
    return false;
  }
  const finished = data.last?.finishedAt == null ? 0 : Date.parse(data.last.finishedAt);
  return data.activeVersion === awaited.version || finished >= awaited.since - 60_000;
}
