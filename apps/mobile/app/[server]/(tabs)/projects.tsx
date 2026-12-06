import type { ServiceSummary } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { useMemo, useState } from "react";
import { RefreshControl, SectionList, StyleSheet, Text, TextInput, View } from "react-native";
import { useI18n } from "../../../src/i18n/I18nProvider";
import { filterProjects } from "../../../src/lib/attention";
import { formatRelative } from "../../../src/lib/format";
import { useServer, useThrottledInvalidate, useTopic } from "../../../src/state/ServerContext";
import { EmptyRow, ErrorView, Loading, Muted, Row, StatusDot } from "../../../src/ui/components";
import { routes } from "../../../src/ui/navigation";
import { usePullRefresh } from "../../../src/ui/pull-refresh";
import { radius, space, usePalette } from "../../../src/ui/theme";
import { serviceTone } from "../../../src/ui/tones";

/** Every project in reach and its services, with their state, searchable by name. */
export default function Projects() {
  const { server, api } = useServer();
  const { t, language } = useI18n();
  const router = useRouter();
  const palette = usePalette();
  const [query, setQuery] = useState("");

  const projects = useQuery({ queryKey: [server.id, "projects"], queryFn: () => api.projects() });
  const refresh = useThrottledInvalidate([[server.id, "projects"]]);
  useTopic("actions", refresh);
  const pull = usePullRefresh(() => projects.refetch());

  const sections = useMemo(
    () =>
      filterProjects(projects.data?.projects ?? [], query).map((project) => ({
        name: project.name,
        count: project.services.length,
        data: project.services,
      })),
    [projects.data, query],
  );

  if (projects.isPending) {
    return <Loading />;
  }

  const subtitle = (service: ServiceSummary) =>
    [
      t(`serviceStatus.${service.status}`),
      service.activeAction !== null
        ? t("projects.busy")
        : service.lastDeployedAt === null
          ? null
          : t("projects.deployed", { when: formatRelative(service.lastDeployedAt, language) }),
    ]
      .filter((part) => part !== null)
      .join(" · ");

  return (
    <SectionList
      style={{ backgroundColor: palette.bg }}
      contentContainerStyle={styles.list}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      sections={sections}
      keyExtractor={(service) => `${service.projectName}/${service.name}`}
      stickySectionHeadersEnabled={false}
      refreshControl={
        <RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} tintColor={palette.muted} />
      }
      ListHeaderComponent={
        <View style={styles.header}>
          {projects.isError ? <ErrorView error={projects.error} onRetry={() => projects.refetch()} /> : null}
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={t("projects.search")}
            placeholderTextColor={palette.off}
            autoCapitalize="none"
            autoCorrect={false}
            clearButtonMode="while-editing"
            returnKeyType="search"
            accessibilityLabel={t("projects.search")}
            style={[
              styles.search,
              { color: palette.ink, backgroundColor: palette.raised, borderColor: palette.rule },
            ]}
          />
        </View>
      }
      ListEmptyComponent={
        projects.isError ? undefined : (
          <EmptyRow
            text={query.trim() === "" ? t("projects.empty") : t("projects.noMatch", { query: query.trim() })}
          />
        )
      }
      renderSectionHeader={({ section }) => (
        <View style={styles.sectionHeader}>
          <Text style={[styles.projectName, { color: palette.ink }]} accessibilityRole="header">
            {section.name}
          </Text>
          <Muted style={styles.count}>{t("projects.serviceCount", { count: section.count })}</Muted>
        </View>
      )}
      renderSectionFooter={({ section }) =>
        section.data.length === 0 ? <EmptyRow text={t("projects.noService")} /> : null
      }
      renderItem={({ item, index, section }) => (
        <View
          style={[
            styles.item,
            { backgroundColor: palette.raised, borderColor: palette.rule },
            index === 0 && styles.first,
            index === section.data.length - 1 && styles.last,
          ]}
        >
          <Row
            title={item.name}
            subtitle={subtitle(item)}
            left={<StatusDot tone={item.activeAction !== null ? "busy" : serviceTone(item.status)} />}
            right={<Muted style={styles.count}>{`${item.replicas.running}/${item.replicas.desired}`}</Muted>}
            onPress={() => router.push(routes.service(server.id, item.projectName, item.name))}
          />
        </View>
      )}
    />
  );
}

const styles = StyleSheet.create({
  list: { padding: space.lg, paddingBottom: space.xl * 2 },
  header: { gap: space.md, marginBottom: space.sm },
  search: { minHeight: 44, borderWidth: 1, borderRadius: radius, paddingHorizontal: space.lg, fontSize: 16 },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "baseline",
    justifyContent: "space-between",
    marginTop: space.lg,
    marginBottom: space.sm,
    marginHorizontal: space.xs,
  },
  projectName: { fontSize: 17, fontWeight: "700" },
  count: { fontSize: 13 },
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
