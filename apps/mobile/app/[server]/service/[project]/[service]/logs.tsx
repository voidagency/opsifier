import {
  type LogLevelFilter,
  type ServiceLogEvent,
  type ServiceLogLine,
  serviceLogsTopic,
} from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { useLocalSearchParams } from "expo-router";
import { type RefObject, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useI18n } from "../../../../../src/i18n/I18nProvider";
import { formatClock } from "../../../../../src/lib/format";
import { applyLogEvent, emptyLiveLog } from "../../../../../src/lib/log-buffer";
import { useServer, useTopic } from "../../../../../src/state/ServerContext";
import { Banner, Button, ErrorView, Muted } from "../../../../../src/ui/components";
import { monoFont, radius, space, usePalette } from "../../../../../src/ui/theme";

type Mode = "live" | "search";
type Since = "hour" | "day" | "week" | "all";
const SINCE_SECONDS: Record<Since, number | undefined> = {
  hour: 3600,
  day: 86_400,
  week: 604_800,
  all: undefined,
};
const LEVELS = ["any", "error", "warn"] as const satisfies readonly LogLevelFilter[];
const SINCES: Since[] = ["hour", "day", "week", "all"];

interface SearchRequest {
  q: string;
  level: (typeof LEVELS)[number];
  since: Since;
}

/** A service's logs: live as they come, or searched back through what Docker still holds. */
export default function Logs() {
  const params = useLocalSearchParams<{ project: string; service: string }>();
  const project = String(params.project);
  const service = String(params.service);
  const { t } = useI18n();
  const palette = usePalette();
  const [mode, setMode] = useState<Mode>("live");

  return (
    <View style={[styles.page, { backgroundColor: palette.bg }]}>
      <View style={[styles.modes, { borderColor: palette.rule }]} accessibilityRole="tablist">
        {(["live", "search"] as const).map((entry) => {
          const selected = entry === mode;
          return (
            <Pressable
              key={entry}
              onPress={() => setMode(entry)}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              style={[styles.mode, selected && { backgroundColor: palette.accent }]}
            >
              <Text style={[styles.modeText, { color: selected ? palette.onAccent : palette.ink }]}>
                {t(`logs.${entry}`)}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {mode === "live" ? (
        <LiveLogs project={project} service={service} />
      ) : (
        <SearchLogs project={project} service={service} />
      )}
    </View>
  );
}

function LiveLogs({ project, service }: { project: string; service: string }) {
  const { t } = useI18n();
  const palette = usePalette();
  const [log, setLog] = useState(emptyLiveLog);
  const [paused, setPaused] = useState(false);
  const list = useRef<FlatList<ServiceLogLine>>(null);

  useTopic<ServiceLogEvent>(paused ? null : serviceLogsTopic(project, service), (event) =>
    setLog((current) => applyLogEvent(current, event)),
  );

  return (
    <View style={styles.flex}>
      <View style={styles.toolbar}>
        <View style={styles.stateRow}>
          {log.state === "connecting" ? <ActivityIndicator color={palette.muted} /> : null}
          <Muted style={log.state === "error" ? { color: palette.bad } : undefined}>
            {paused ? t("logs.pause") : t(`logs.state.${log.state}`)}
          </Muted>
        </View>
        <Pressable
          onPress={() => setPaused((value) => !value)}
          accessibilityRole="button"
          style={[styles.chip, { borderColor: palette.rule }]}
        >
          <Text style={{ color: palette.ink, fontWeight: "600" }}>
            {paused ? t("logs.resume") : t("logs.pause")}
          </Text>
        </Pressable>
      </View>
      <LogList
        listRef={list}
        lines={log.lines}
        empty={log.state === "connecting" ? null : t("logs.noLines")}
        follow={!paused}
      />
    </View>
  );
}

function SearchLogs({ project, service }: { project: string; service: string }) {
  const { server, api } = useServer();
  const { t } = useI18n();
  const palette = usePalette();
  const [draft, setDraft] = useState<SearchRequest>({ q: "", level: "any", since: "day" });
  const [request, setRequest] = useState<SearchRequest | null>(null);
  const list = useRef<FlatList<ServiceLogLine>>(null);

  const result = useQuery({
    queryKey: [server.id, "logs-search", project, service, request],
    queryFn: () => {
      const current = request as SearchRequest;
      const since = SINCE_SECONDS[current.since];
      return api.logs(
        { project, service },
        { q: current.q, level: current.level, limit: 500, ...(since === undefined ? {} : { since }) },
      );
    },
    enabled: request !== null,
    staleTime: 0,
  });

  const chip = (selected: boolean) => [
    styles.chip,
    {
      borderColor: selected ? palette.accent : palette.rule,
      backgroundColor: selected ? palette.accent : "transparent",
    },
  ];
  const chipText = (selected: boolean) => ({
    color: selected ? palette.onAccent : palette.ink,
    fontWeight: "600" as const,
  });

  return (
    <View style={styles.flex}>
      <View style={styles.form}>
        <TextInput
          value={draft.q}
          onChangeText={(q) => setDraft((current) => ({ ...current, q }))}
          onSubmitEditing={() => setRequest({ ...draft })}
          placeholder={t("logs.query")}
          placeholderTextColor={palette.off}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          accessibilityLabel={t("logs.query")}
          style={[
            styles.input,
            { color: palette.ink, borderColor: palette.rule, backgroundColor: palette.raised },
          ]}
        />
        <View style={styles.chips}>
          {LEVELS.map((level) => (
            <Pressable
              key={level}
              onPress={() => setDraft((current) => ({ ...current, level }))}
              accessibilityRole="button"
              accessibilityState={{ selected: draft.level === level }}
              style={chip(draft.level === level)}
            >
              <Text style={chipText(draft.level === level)}>{t(`logs.level.${level}`)}</Text>
            </Pressable>
          ))}
        </View>
        <View style={styles.chips}>
          {SINCES.map((since) => (
            <Pressable
              key={since}
              onPress={() => setDraft((current) => ({ ...current, since }))}
              accessibilityRole="button"
              accessibilityState={{ selected: draft.since === since }}
              style={chip(draft.since === since)}
            >
              <Text style={chipText(draft.since === since)}>{t(`logs.since.${since}`)}</Text>
            </Pressable>
          ))}
        </View>
        <Button label={t("logs.run")} onPress={() => setRequest({ ...draft })} loading={result.isFetching} />
        {result.isError ? <ErrorView error={result.error} /> : null}
        {result.data?.truncated === true ? <Banner tone="busy" text={t("logs.truncated")} /> : null}
      </View>
      {request === null ? null : (
        <LogList
          listRef={list}
          lines={result.data?.lines ?? []}
          empty={result.isFetching ? null : t("logs.noLines")}
          follow={false}
        />
      )}
    </View>
  );
}

function LogList({
  lines,
  empty,
  follow,
  listRef,
}: {
  lines: ServiceLogLine[];
  empty: string | null;
  follow: boolean;
  listRef: RefObject<FlatList<ServiceLogLine> | null>;
}) {
  const { t } = useI18n();
  const palette = usePalette();
  return (
    <FlatList
      ref={listRef}
      style={[styles.log, { backgroundColor: palette.logBg }]}
      contentContainerStyle={styles.logContent}
      data={lines}
      keyExtractor={(line, index) => `${line.seq}-${index}`}
      initialNumToRender={40}
      windowSize={11}
      onContentSizeChange={() => {
        if (follow) {
          listRef.current?.scrollToEnd({ animated: false });
        }
      }}
      ListEmptyComponent={
        empty === null ? undefined : <Text style={[styles.line, { color: palette.logInk }]}>{empty}</Text>
      }
      renderItem={({ item }) =>
        item.gap === true ? (
          <Text style={[styles.line, { color: palette.off }]}>… {t("logs.gap")}</Text>
        ) : (
          <Text
            style={[styles.line, { color: item.stream === "stderr" ? palette.logBad : palette.logInk }]}
            selectable
          >
            {item.at === null ? "" : <Text style={{ color: palette.off }}>{formatClock(item.at)} </Text>}
            {item.line}
          </Text>
        )
      }
    />
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, padding: space.md, gap: space.md },
  flex: { flex: 1, gap: space.md },
  modes: { flexDirection: "row", borderWidth: 1, borderRadius: radius, padding: 3, gap: 3 },
  mode: { flex: 1, minHeight: 36, borderRadius: radius - 3, alignItems: "center", justifyContent: "center" },
  modeText: { fontSize: 14, fontWeight: "600" },
  toolbar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.md },
  stateRow: { flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 1 },
  chip: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
    minHeight: 32,
    justifyContent: "center",
  },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  form: { gap: space.md },
  input: { minHeight: 44, borderWidth: 1, borderRadius: radius, paddingHorizontal: space.lg, fontSize: 16 },
  log: { flex: 1, borderRadius: radius },
  logContent: { padding: space.md },
  line: { fontFamily: monoFont, fontSize: 12, lineHeight: 17 },
});
