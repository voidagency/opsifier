import { studioProjectName } from "@opsifier/client";
import type { StudioApp } from "@opsifier/contract";
import { useRouter } from "expo-router";
import { useState } from "react";
import { FlatList, RefreshControl, StyleSheet, Text, View } from "react-native";
import { useI18n } from "../../i18n/I18nProvider";
import { formatRelative } from "../../lib/format";
import { useServer } from "../../state/ServerContext";
import { useCall } from "../../state/use-server-query";
import { Button, Card, EmptyRow, ErrorView, Loading, Muted, Row, StatusDot } from "../../ui/components";
import { IconButton } from "../../ui/kit/controls";
import { Icon } from "../../ui/kit/Icon";
import { confirm, showMenu } from "../../ui/kit/menu";
import { routes, useScreenFocused } from "../../ui/navigation";
import { usePullRefresh } from "../../ui/pull-refresh";
import { space, usePalette } from "../../ui/theme";
import { serviceTone } from "../../ui/tones";
import { useIsAdmin, useStudioOverview } from "./queries";
import { AddProjectSheet, MembersSheet, RemoveProjectSheet } from "./sheets";

const targetOf = (app: StudioApp) => ({ project: app.project, service: app.service });

type Open = { kind: "add" } | { kind: "members" | "remove"; app: StudioApp };

/** The projects someone works on with the agent: what each is at, and the way in. */
export default function StudioScreen() {
  const { server } = useServer();
  const { t, language } = useI18n();
  const router = useRouter();
  const palette = usePalette();
  const focused = useScreenFocused();
  const admin = useIsAdmin();
  const studio = useStudioOverview(focused ? 15_000 : false);
  const pull = usePullRefresh(() => studio.refetch());
  const [open, setOpen] = useState<Open | null>(null);

  const pause = useCall((api, app: StudioApp) => api.studio.pause(targetOf(app)), {
    refresh: [["studio"]],
    done: (_answer, app) => t("studio.pause.done", { name: studioProjectName(app) }),
  });
  const resume = useCall((api, app: StudioApp) => api.studio.resume(targetOf(app)), {
    refresh: [["studio"]],
    done: (_answer, app) => t("studio.pause.resumed", { name: studioProjectName(app) }),
  });

  if (studio.isPending) {
    return <Loading />;
  }

  const more = (app: StudioApp) =>
    showMenu(
      t,
      [
        {
          label: t("studio.service"),
          icon: "cube-outline",
          onPress: () => router.push(routes.service(server.id, app.project, app.service)),
        },
        admin
          ? {
              label: t("studio.members.title"),
              icon: "people-outline",
              onPress: () => setOpen({ kind: "members", app }),
            }
          : null,
        app.paused !== null
          ? { label: t("studio.pause.resume"), icon: "play-outline", onPress: () => resume.mutate(app) }
          : admin
            ? {
                label: t("studio.pause.action"),
                icon: "pause-outline",
                onPress: async () => {
                  const sure = await confirm(t, {
                    title: t("studio.pause.title", { name: studioProjectName(app) }),
                    body: t("studio.pause.text"),
                    action: t("studio.pause.action"),
                  });
                  if (sure) {
                    pause.mutate(app);
                  }
                },
              }
            : null,
        admin
          ? {
              label: t("studio.remove.action"),
              icon: "trash-outline",
              destructive: true,
              onPress: () => setOpen({ kind: "remove", app }),
            }
          : null,
      ],
      studioProjectName(app),
    );

  const state = (app: StudioApp): string =>
    app.paused !== null
      ? t("studio.pause.badge")
      : app.agentMode === "missing"
        ? t("studio.agentMissing")
        : t(`studio.preview.status.${app.previewStatus}`);
  const last = (app: StudioApp): string =>
    app.lastConversation === null
      ? t("studio.noConversation")
      : `${app.lastConversation.title ?? t("studio.untitled")} · ${formatRelative(app.lastConversation.updatedAt, language)}`;

  const apps = studio.data?.apps ?? [];
  const canAdd = admin && studio.data?.canAddProjects === true;
  return (
    <>
      <FlatList
        data={apps}
        keyExtractor={(app) => `${app.project}/${app.service}`}
        style={{ backgroundColor: palette.bg }}
        contentContainerStyle={styles.list}
        contentInsetAdjustmentBehavior="automatic"
        refreshControl={
          <RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} tintColor={palette.muted} />
        }
        ListHeaderComponent={
          <View style={styles.head}>
            {studio.isError ? <ErrorView error={studio.error} onRetry={() => studio.refetch()} /> : null}
            <Muted>{t("studio.lead")}</Muted>
            {canAdd ? (
              <Button
                label={t("studio.add.action")}
                variant="secondary"
                onPress={() => setOpen({ kind: "add" })}
              />
            ) : null}
          </View>
        }
        ListEmptyComponent={
          studio.isError ? undefined : (
            <EmptyRow
              text={t(admin ? (canAdd ? "studio.empty" : "studio.emptyNoFolder") : "studio.emptyMember")}
            />
          )
        }
        renderItem={({ item: app }) => (
          <Card>
            <Row
              title={studioProjectName(app)}
              accessibilityLabel={t("studio.open", { name: studioProjectName(app) })}
              left={
                <View style={[styles.mark, { backgroundColor: palette.wash }]}>
                  <Icon
                    name={app.paused === null ? "color-wand-outline" : "pause"}
                    size={20}
                    color={palette.accent}
                  />
                </View>
              }
              subtitle={last(app)}
              action={
                <IconButton
                  icon="ellipsis-horizontal"
                  label={`${t("common.more")}, ${studioProjectName(app)}`}
                  onPress={() => more(app)}
                />
              }
              chevron={false}
              onPress={() => router.push(routes.studio(server.id, app.project, app.service))}
            />
            <View style={styles.state}>
              <StatusDot tone={app.paused === null ? serviceTone(app.previewStatus) : "off"} />
              <Text style={[styles.stateText, { color: palette.muted }]}>{state(app)}</Text>
            </View>
          </Card>
        )}
      />
      {open?.kind === "add" ? (
        <AddProjectSheet own={studio.data?.agentPerProject === true} onClose={() => setOpen(null)} />
      ) : null}
      {open?.kind === "members" ? (
        <MembersSheet target={targetOf(open.app)} onClose={() => setOpen(null)} />
      ) : null}
      {open?.kind === "remove" ? <RemoveProjectSheet app={open.app} onClose={() => setOpen(null)} /> : null}
    </>
  );
}

const styles = StyleSheet.create({
  list: { padding: space.lg, gap: space.md, paddingBottom: space.xl * 2 },
  head: { gap: space.md, marginBottom: space.xs },
  mark: { width: 40, height: 40, borderRadius: 10, alignItems: "center", justifyContent: "center" },
  state: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.lg,
    paddingBottom: space.md,
  },
  stateText: { fontSize: 14 },
});
