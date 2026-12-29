import { useQuery } from "@tanstack/react-query";
import { Tabs, useRouter } from "expo-router";
import { useMemo, useState } from "react";
import { Pressable, RefreshControl, SectionList, StyleSheet, Text, TextInput, View } from "react-native";
import { NewProjectSheet } from "../../../src/features/create/NewProjectSheet";
import { ServiceRow } from "../../../src/features/project/ServiceRow";
import { useI18n } from "../../../src/i18n/I18nProvider";
import { filterProjects } from "../../../src/lib/attention";
import { useServer, useThrottledInvalidate, useTopic } from "../../../src/state/ServerContext";
import { useMay } from "../../../src/state/use-server-query";
import { EmptyRow, ErrorView, Loading, Muted } from "../../../src/ui/components";
import { IconButton } from "../../../src/ui/kit/controls";
import { Icon } from "../../../src/ui/kit/Icon";
import { showMenu } from "../../../src/ui/kit/menu";
import { routes } from "../../../src/ui/navigation";
import { usePullRefresh } from "../../../src/ui/pull-refresh";
import { radius, space, usePalette } from "../../../src/ui/theme";

/** Every project in reach and its services, with their state, searchable by name. */
export default function Projects() {
  const { server, api } = useServer();
  const { t } = useI18n();
  const may = useMay();
  const [making, setMaking] = useState(false);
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

  const mayMake = may("createProject");
  const add = () =>
    showMenu(t, [
      {
        label: t("create.title"),
        icon: "add-outline",
        onPress: () => router.push(routes.create(server.id)),
      },
      mayMake
        ? { label: t("create.newProject"), icon: "folder-open-outline", onPress: () => setMaking(true) }
        : null,
    ]);
  const mayAdd = mayMake || (projects.data?.projects ?? []).some((one) => may("createService", one.name));

  return (
    <>
      <Tabs.Screen
        options={{
          headerRightContainerStyle: styles.add,
          headerRight: mayAdd
            ? () => <IconButton icon="add" label={t("projects.add")} onPress={add} size={26} />
            : undefined,
        }}
      />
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
            {projects.isError ? (
              <ErrorView error={projects.error} onRetry={() => projects.refetch()} />
            ) : null}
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
              text={
                query.trim() === "" ? t("projects.empty") : t("projects.noMatch", { query: query.trim() })
              }
            />
          )
        }
        renderSectionHeader={({ section }) => (
          <Pressable
            onPress={() => router.push(routes.project(server.id, section.name))}
            accessibilityRole="button"
            accessibilityLabel={`${section.name}, ${t("projects.serviceCount", { count: section.count })}`}
            hitSlop={8}
            style={styles.sectionHeader}
          >
            <Text style={[styles.projectName, { color: palette.ink }]}>{section.name}</Text>
            <View style={styles.more}>
              <Muted style={styles.count}>{t("projects.serviceCount", { count: section.count })}</Muted>
              <Icon name="chevron-forward" size={16} color={palette.muted} />
            </View>
          </Pressable>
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
            <ServiceRow service={item} />
          </View>
        )}
      />
      {making ? (
        <NewProjectSheet
          onCreated={(name) => {
            setMaking(false);
            router.push(routes.project(server.id, name));
          }}
          onClose={() => setMaking(false)}
        />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  list: { padding: space.lg, paddingBottom: space.xl * 2 },
  header: { gap: space.md, marginBottom: space.sm },
  search: { minHeight: 44, borderWidth: 1, borderRadius: radius, paddingHorizontal: space.lg, fontSize: 16 },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: space.lg,
    marginBottom: space.sm,
    marginHorizontal: space.xs,
  },
  projectName: { fontSize: 17, fontWeight: "700" },
  count: { fontSize: 13 },
  add: { paddingRight: space.md },
  more: { flexDirection: "row", alignItems: "center", gap: space.xs },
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
