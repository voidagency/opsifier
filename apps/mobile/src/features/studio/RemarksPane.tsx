import type { ServiceRef } from "@opsifier/client";
import type { StudioAppDetail, StudioRemark } from "@opsifier/contract";
import { useState } from "react";
import { ActivityIndicator, FlatList, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useI18n } from "../../i18n/I18nProvider";
import { formatRelative } from "../../lib/format";
import { pictureUrl } from "../../lib/picture-url";
import { useCall, useServerQuery } from "../../state/use-server-query";
import { Button, Card, ErrorView, Muted } from "../../ui/components";
import { Chips, IconButton } from "../../ui/kit/controls";
import { confirm, showMenu } from "../../ui/kit/menu";
import { Pictures } from "../../ui/kit/Pictures";
import { space, usePalette } from "../../ui/theme";
import { studioKeys } from "./queries";

/** A remark's screenshot, read once: it never changes. */
export function useRemarkScreenshot(target: ServiceRef, remark: StudioRemark | null) {
  return useServerQuery(
    [...studioKeys.remarks(target), "screenshot", remark?.id ?? ""],
    async (api, signal) => pictureUrl(await api.studio.remarkScreenshot(target, remark?.id ?? "", signal)),
    { enabled: remark?.screenshot === true, staleTime: Number.POSITIVE_INFINITY },
  );
}

/** The colour of a remark's number, here as on the page: to deal with, with the agent, dealt with. */
const PIN_COLORS: Record<StudioRemark["status"], string> = {
  new: "#f97316",
  in_progress: "#2563eb",
  done: "#6b7280",
};

/** What clients and the team wrote on the preview: to hand to the agent, to see in place, to mark done. */
export function RemarksPane({
  target,
  app,
  remarks,
  loading,
  error,
  onRetry,
  selected,
  onShow,
  onHand,
  onOpenLinks,
}: {
  target: ServiceRef;
  app: StudioAppDetail;
  remarks: readonly StudioRemark[];
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  selected: string | null;
  onShow: (remark: StudioRemark) => void;
  onHand: (remark: StudioRemark) => void;
  onOpenLinks: () => void;
}) {
  const { t } = useI18n();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const [filter, setFilter] = useState<"open" | "done">("open");
  const update = useCall(
    (api, { remark, status }: { remark: StudioRemark; status: StudioRemark["status"] }) =>
      api.studio.updateRemark(target, remark.id, { status }),
    {
      refresh: [studioKeys.remarks(target)],
      done: (_answer, { remark, status }) =>
        status === "done" ? t("studio.remarks.doneToast", { number: remark.number }) : t("common.saved"),
    },
  );
  const remove = useCall((api, remark: StudioRemark) => api.studio.deleteRemark(target, remark.id), {
    refresh: [studioKeys.remarks(target)],
  });

  const open = remarks.filter((remark) => remark.status !== "done");
  const done = remarks.filter((remark) => remark.status === "done");
  // The one someone touched on the page comes first.
  const shown = [...(filter === "open" ? open : done)].sort(
    (a, b) => Number(b.id === selected) - Number(a.id === selected),
  );

  const more = (remark: StudioRemark) =>
    showMenu(
      t,
      [
        remark.status === "done"
          ? {
              label: t("studio.remarks.reopen"),
              icon: "arrow-undo-outline",
              onPress: () => update.mutate({ remark, status: "new" }),
            }
          : {
              label: t("studio.remarks.markDone"),
              icon: "checkmark-outline",
              onPress: () => update.mutate({ remark, status: "done" }),
            },
        {
          label: t("studio.remarks.delete"),
          icon: "trash-outline",
          destructive: true,
          onPress: async () => {
            const sure = await confirm(t, {
              title: t("studio.remarks.deleteTitle", { number: remark.number }),
              body: t("studio.remarks.deleteText"),
              action: t("common.delete"),
              destructive: true,
            });
            if (sure) {
              remove.mutate(remark);
            }
          },
        },
      ],
      t("studio.remarks.name", { number: remark.number }),
    );

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={palette.muted} />
      </View>
    );
  }
  return (
    <FlatList
      data={shown}
      keyExtractor={(remark) => remark.id}
      contentContainerStyle={[styles.list, { paddingBottom: insets.bottom + space.xl }]}
      ListHeaderComponent={
        <View style={styles.head}>
          {error === null || error === undefined ? null : <ErrorView error={error} onRetry={onRetry} />}
          {remarks.length === 0 ? null : (
            <Chips
              value={filter}
              onChange={setFilter}
              options={[
                { value: "open", label: t("studio.remarks.open", { count: open.length }) },
                { value: "done", label: t("studio.remarks.done", { count: done.length }) },
              ]}
            />
          )}
        </View>
      }
      ListEmptyComponent={
        <View style={styles.empty}>
          <Muted style={styles.emptyText}>
            {t(
              remarks.length === 0
                ? "studio.remarks.empty"
                : filter === "open"
                  ? "studio.remarks.noneOpen"
                  : "studio.remarks.noneDone",
            )}
          </Muted>
          {remarks.length === 0 ? (
            <Button label={t("studio.links.title")} variant="secondary" onPress={onOpenLinks} />
          ) : null}
        </View>
      }
      renderItem={({ item }) => (
        <RemarkCard
          target={target}
          remark={item}
          selected={item.id === selected}
          canShow={app.paused === null}
          onShow={() => onShow(item)}
          onHand={() => onHand(item)}
          onMore={() => more(item)}
        />
      )}
    />
  );
}

function RemarkCard({
  target,
  remark,
  selected,
  canShow,
  onShow,
  onHand,
  onMore,
}: {
  target: ServiceRef;
  remark: StudioRemark;
  selected: boolean;
  canShow: boolean;
  onShow: () => void;
  onHand: () => void;
  onMore: () => void;
}) {
  const { t, language } = useI18n();
  const palette = usePalette();
  const screenshot = useRemarkScreenshot(target, remark);
  const about = [
    remark.authorKind === "guest" ? t("studio.remarks.fromClient", { name: remark.author }) : remark.author,
    remark.path,
    formatRelative(remark.createdAt, language),
    remark.status === "in_progress" ? t("studio.remarks.withAgent") : null,
  ].filter((part) => part !== null);
  return (
    <Card style={selected ? { ...styles.card, borderColor: palette.accent } : styles.card}>
      <View style={styles.cardHead}>
        <View style={[styles.number, { backgroundColor: PIN_COLORS[remark.status] }]}>
          <Text style={[styles.numberText, { color: "#ffffff" }]}>{remark.number}</Text>
        </View>
        <Muted style={styles.about}>{about.join(" · ")}</Muted>
        <IconButton
          icon="ellipsis-horizontal"
          label={t("studio.remarks.actions", { number: remark.number })}
          onPress={onMore}
        />
      </View>
      <Text style={[styles.words, { color: palette.ink }]} selectable>
        {remark.text}
      </Text>
      {screenshot.data === undefined ? null : (
        <Pictures
          urls={[screenshot.data]}
          label={t("studio.remarks.screenshot", { number: remark.number })}
        />
      )}
      {screenshot.isError ? <Muted>{t("studio.remarks.screenshotFailed")}</Muted> : null}
      <View style={styles.actions}>
        {remark.status === "done" ? null : (
          <Button label={t("studio.remarks.hand")} compact onPress={onHand} />
        )}
        <Button
          label={t("studio.remarks.show")}
          variant="secondary"
          compact
          disabled={!canShow}
          onPress={onShow}
        />
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  list: { padding: space.lg, gap: space.md },
  head: { gap: space.md },
  empty: { gap: space.lg, paddingVertical: space.xl },
  emptyText: { textAlign: "center", lineHeight: 21 },
  card: { padding: space.lg, gap: space.md },
  cardHead: { flexDirection: "row", alignItems: "center", gap: space.sm },
  number: {
    minWidth: 24,
    height: 24,
    borderRadius: 12,
    paddingHorizontal: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  numberText: { fontSize: 13, fontWeight: "700" },
  about: { flex: 1, fontSize: 13 },
  words: { fontSize: 16, lineHeight: 22 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
});
