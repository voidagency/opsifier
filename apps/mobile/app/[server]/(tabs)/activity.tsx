import type { ActionEntry } from "@opsifier/contract";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { useState } from "react";
import { ActivityIndicator, FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from "react-native";
import { actionLabel } from "../../../src/i18n/action-labels";
import { useI18n } from "../../../src/i18n/I18nProvider";
import { formatRelative } from "../../../src/lib/format";
import { useServer, useThrottledInvalidate, useTopic } from "../../../src/state/ServerContext";
import { EmptyRow, ErrorView, Row, StatusDot } from "../../../src/ui/components";
import { routes } from "../../../src/ui/navigation";
import { usePullRefresh } from "../../../src/ui/pull-refresh";
import { radius, space, usePalette } from "../../../src/ui/theme";
import { actionTone } from "../../../src/ui/tones";

type Filter = "all" | "running" | "failed";
const FILTERS: Filter[] = ["all", "running", "failed"];

/** Everything the panel did and is doing, newest first, as it happens. */
export default function Activity() {
  const { server, api } = useServer();
  const { t, language } = useI18n();
  const router = useRouter();
  const palette = usePalette();
  const [filter, setFilter] = useState<Filter>("all");

  const actions = useInfiniteQuery({
    queryKey: [server.id, "actions", "list", filter],
    queryFn: ({ pageParam }) =>
      api.actions({
        limit: 30,
        ...(pageParam === undefined ? {} : { cursor: pageParam }),
        ...(filter === "all" ? {} : { status: filter }),
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const refresh = useThrottledInvalidate([[server.id, "actions"]]);
  useTopic("actions", refresh);
  const pull = usePullRefresh(() => actions.refetch());

  const items = actions.data?.pages.flatMap((page) => page.items) ?? [];
  const subtitle = (action: ActionEntry) =>
    [
      action.projectName === null
        ? null
        : [action.projectName, action.serviceName].filter((part) => part !== null).join(" / "),
      `${t(`actionStatus.${action.status}`)} · ${formatRelative(action.createdAt, language)}`,
      action.actorEmail === null ? null : t("common.by", { email: action.actorEmail }),
    ]
      .filter((part) => part !== null)
      .join("\n");

  return (
    <FlatList
      style={{ backgroundColor: palette.bg }}
      contentContainerStyle={styles.list}
      contentInsetAdjustmentBehavior="automatic"
      data={items}
      keyExtractor={(action) => action.id}
      onEndReachedThreshold={0.5}
      onEndReached={() => {
        if (actions.hasNextPage && !actions.isFetchingNextPage) {
          actions.fetchNextPage().catch(() => undefined);
        }
      }}
      refreshControl={
        <RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} tintColor={palette.muted} />
      }
      ListHeaderComponent={
        <View style={styles.header}>
          <View style={[styles.filters, { borderColor: palette.rule }]} accessibilityRole="tablist">
            {FILTERS.map((entry) => {
              const selected = entry === filter;
              return (
                <Pressable
                  key={entry}
                  onPress={() => setFilter(entry)}
                  accessibilityRole="tab"
                  accessibilityState={{ selected }}
                  style={[styles.filter, selected && { backgroundColor: palette.accent }]}
                >
                  <Text style={[styles.filterText, { color: selected ? palette.onAccent : palette.ink }]}>
                    {t(`activity.${entry}`)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {actions.isError ? <ErrorView error={actions.error} onRetry={() => actions.refetch()} /> : null}
        </View>
      }
      ListEmptyComponent={
        actions.isPending ? (
          <ActivityIndicator color={palette.muted} style={{ margin: space.xl }} />
        ) : actions.isError ? undefined : (
          <EmptyRow text={t("activity.empty")} />
        )
      }
      ListFooterComponent={
        actions.isFetchingNextPage ? (
          <ActivityIndicator color={palette.muted} style={{ margin: space.lg }} />
        ) : undefined
      }
      renderItem={({ item, index }) => (
        <View
          style={[
            styles.item,
            { backgroundColor: palette.raised, borderColor: palette.rule },
            index === 0 && styles.first,
            index === items.length - 1 && styles.last,
          ]}
        >
          <Row
            title={actionLabel(item, language)}
            subtitle={subtitle(item)}
            left={<StatusDot tone={actionTone(item.status)} />}
            onPress={() => router.push(routes.action(server.id, item.id))}
          />
        </View>
      )}
    />
  );
}

const styles = StyleSheet.create({
  list: { padding: space.lg, paddingBottom: space.xl * 2 },
  header: { gap: space.md, marginBottom: space.md },
  filters: { flexDirection: "row", borderWidth: 1, borderRadius: radius, padding: 3, gap: 3 },
  filter: {
    flex: 1,
    minHeight: 36,
    borderRadius: radius - 3,
    alignItems: "center",
    justifyContent: "center",
  },
  filterText: { fontSize: 14, fontWeight: "600" },
  item: {
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderRightWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  first: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopLeftRadius: radius,
    borderTopRightRadius: radius,
  },
  last: { borderBottomLeftRadius: radius, borderBottomRightRadius: radius },
});
