import type { ServiceRef } from "@opsifier/client";
import { cronProblem, type ScriptEntry, type ScriptRun, type ScriptRunStatus } from "@opsifier/contract";
import { getCalendars } from "expo-localization";
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { useI18n } from "../../i18n/I18nProvider";
import { elapsed, formatDuration, formatMoment, formatRelative } from "../../lib/format";
import { useCall, useMay, useServerQuery } from "../../state/use-server-query";
import { Button, Muted, Pill, Row, Section, Separator, StatusDot } from "../../ui/components";
import { Chips } from "../../ui/kit/controls";
import { SwitchRow, TextField } from "../../ui/kit/fields";
import { confirm, showMenu } from "../../ui/kit/menu";
import { QueryPart } from "../../ui/kit/QueryPart";
import { PulledScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { Sheet } from "../../ui/kit/sheet";
import { monoFont, radius, space, type Tone, usePalette } from "../../ui/theme";
import { serviceKey } from "./keys";

const toneOf = (status: ScriptRunStatus): Tone =>
  ({
    queued: "busy",
    running: "busy",
    succeeded: "ok",
    failed: "bad",
    timed_out: "bad",
    cancelled: "off",
    skipped: "off",
    unknown: "busy",
  })[status] as Tone;

const isOver = (status: ScriptRunStatus): boolean => status !== "queued" && status !== "running";

type Open =
  | { kind: "edit"; script: ScriptEntry | null; index: number | null }
  | { kind: "run"; id: string; name: string }
  | null;

/** The commands saved with a service, and what became of each run. */
export function ScriptsPage({ target }: { target: ServiceRef }) {
  const { t, language } = useI18n();
  const may = useMay();
  const [open, setOpen] = useState<Open>(null);
  const refresh = [serviceKey("scripts", target), serviceKey("script-runs", target)];
  const scripts = useServerQuery(serviceKey("scripts", target), (api) => api.scripts(target));
  const runs = useServerQuery(
    serviceKey("script-runs", target),
    (api) => api.pages.scriptRuns(target, { limit: 30 }),
    { refetchInterval: (page) => (page?.items.some((run) => !isOver(run.status)) ? 3_000 : false) },
  );
  const start = useCall((api, name: string) => api.runScript(target, name), {
    refresh,
    done: (_answer, name) => t("work.scripts.started", { name }),
    onDone: (answer, name) => setOpen({ kind: "run", id: answer.run.id, name }),
  });
  const remove = useCall((api, index: number) => api.removeScript(target, index), {
    refresh,
    done: t("work.scripts.removed"),
  });
  const askRun = async (name: string) => {
    const sure = await confirm(t, {
      title: t("work.scripts.runTitle", { name }),
      body: t("work.scripts.runText"),
      action: t("work.scripts.run"),
    });
    if (sure) {
      start.mutate(name);
    }
  };
  const openScript = (script: ScriptEntry, index: number) =>
    showMenu(
      t,
      [
        may("runScript", target.project)
          ? { label: t("work.scripts.run"), icon: "play-outline", onPress: () => askRun(script.name) }
          : null,
        may("saveScript", target.project)
          ? {
              label: t("common.edit"),
              icon: "create-outline",
              onPress: () => setOpen({ kind: "edit", script, index }),
            }
          : null,
        may("removeScript", target.project)
          ? {
              label: t("common.delete"),
              icon: "trash-outline",
              destructive: true,
              onPress: async () => {
                const sure = await confirm(t, {
                  title: t("work.scripts.removeTitle", { name: script.name }),
                  body: t("work.scripts.removeText"),
                  action: t("common.delete"),
                  destructive: true,
                });
                if (sure) {
                  remove.mutate(index);
                }
              },
            }
          : null,
      ],
      script.name,
    );
  const aboutScript = (script: ScriptEntry) =>
    [
      script.schedule === null
        ? null
        : t("work.scripts.scheduled", { cron: script.schedule.cron, zone: script.schedule.timeZone }),
      script.nextRunAt === null
        ? null
        : t("work.scripts.next", { when: formatMoment(script.nextRunAt, language) }),
      script.runAfterDeploy ? t("work.scripts.afterDeploy") : null,
    ]
      .filter((part) => part !== null)
      .join(" · ") || script.script.trim().split("\n", 1)[0];
  const aboutRun = (run: ScriptRun) => {
    const took = elapsed(run.startedAt, run.finishedAt);
    return [
      t(`work.scripts.status.${run.status}`),
      formatRelative(run.createdAt, language),
      took === null || run.finishedAt === null ? null : formatDuration(took, language),
      t(`work.scripts.origin.${run.origin}`),
    ]
      .filter((part) => part !== null)
      .join(" · ");
  };
  return (
    <PulledScreen queries={[scripts, runs]}>
      <Muted>{t("work.scripts.lead")}</Muted>
      {may("addScript", target.project) ? (
        <Button
          label={t("work.scripts.add")}
          onPress={() => setOpen({ kind: "edit", script: null, index: null })}
        />
      ) : null}
      <Section>
        <QueryPart query={scripts}>
          {(data) => (
            <Rows
              items={data.scripts.map((script, index) => ({ script, index }))}
              keyOf={(one) => one.script.name}
              empty={t("work.scripts.empty")}
            >
              {({ script, index }) => (
                <Row
                  title={script.name}
                  subtitle={aboutScript(script)}
                  onPress={() => openScript(script, index)}
                  chevron={false}
                />
              )}
            </Rows>
          )}
        </QueryPart>
      </Section>
      <Section title={t("work.scripts.runs")}>
        <QueryPart query={runs}>
          {(data) => (
            <Rows items={data.items} keyOf={(run) => run.id} empty={t("work.scripts.runsEmpty")}>
              {(run) => (
                <Row
                  title={run.scriptName}
                  subtitle={aboutRun(run)}
                  left={<StatusDot tone={toneOf(run.status)} />}
                  onPress={() => setOpen({ kind: "run", id: run.id, name: run.scriptName })}
                />
              )}
            </Rows>
          )}
        </QueryPart>
      </Section>
      {open?.kind === "edit" ? (
        <EditScript
          target={target}
          script={open.script}
          index={open.index}
          refresh={refresh}
          onClose={() => setOpen(null)}
        />
      ) : null}
      {open?.kind === "run" ? (
        <RunSheet target={target} id={open.id} name={open.name} onClose={() => setOpen(null)} />
      ) : null}
    </PulledScreen>
  );
}

/** One run: how it went, and what it wrote, read again until it is over. */
function RunSheet({
  target,
  id,
  name,
  onClose,
}: {
  target: ServiceRef;
  id: string;
  name: string;
  onClose: () => void;
}) {
  const { t, language } = useI18n();
  const palette = usePalette();
  const may = useMay();
  const run = useServerQuery(
    [...serviceKey("script-run", target), id],
    (api, signal) => api.scriptRun(target, id, signal),
    { refetchInterval: (data) => (data === undefined || !isOver(data.status) ? 1_500 : false) },
  );
  const stop = useCall((api) => api.pages.cancelScriptRun(target, id), {
    refresh: [serviceKey("script-run", target), serviceKey("script-runs", target)],
  });
  const askStop = async () => {
    const sure = await confirm(t, {
      title: t("work.scripts.stopTitle", { name }),
      body: t("work.scripts.stopText"),
      action: t("work.scripts.stop"),
      destructive: true,
    });
    if (sure) {
      stop.mutate(undefined);
    }
  };
  return (
    <Sheet
      title={name}
      onClose={onClose}
      footer={
        run.data !== undefined && !isOver(run.data.status) && may("cancelScriptRun", target.project) ? (
          <Button
            label={t("work.scripts.stop")}
            variant="danger"
            loading={stop.isPending}
            onPress={askStop}
          />
        ) : undefined
      }
    >
      <QueryPart query={run}>
        {(data) => {
          const took = elapsed(data.startedAt, data.finishedAt);
          return (
            <>
              <View style={styles.facts}>
                <Pill label={t(`work.scripts.status.${data.status}`)} tone={toneOf(data.status)} />
                <Muted>
                  {[
                    formatMoment(data.createdAt, language),
                    took === null ? null : formatDuration(took, language),
                    data.exitCode === null ? null : t("work.scripts.exitCode", { code: data.exitCode }),
                    t(`work.scripts.origin.${data.origin}`),
                    data.actorEmail,
                  ]
                    .filter((part) => part !== null)
                    .join(" · ")}
                </Muted>
                {/* The panel's own words: only it knows what it saw of the run. */}
                {data.note === null ? null : <Muted>{data.note.message}</Muted>}
              </View>
              <View style={[styles.output, { backgroundColor: palette.logBg }]}>
                <Text selectable style={[styles.outputText, { color: palette.logInk }]}>
                  {data.output === ""
                    ? isOver(data.status)
                      ? t("work.scripts.noOutput")
                      : "…"
                    : data.output}
                </Text>
              </View>
              {data.outputTruncated ? <Muted>{t("work.scripts.truncated")}</Muted> : null}
            </>
          );
        }}
      </QueryPart>
    </Sheet>
  );
}

const PRESETS = { hourly: "0 * * * *", night: "0 2 * * *", weekly: "0 6 * * 1" } as const;

function EditScript({
  target,
  script,
  index,
  refresh,
  onClose,
}: {
  target: ServiceRef;
  script: ScriptEntry | null;
  /** Its place in the service's list. Null for a new one. */
  index: number | null;
  refresh: readonly (readonly string[])[];
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState(script?.name ?? "");
  const [text, setText] = useState(script?.script ?? "");
  const [afterDeploy, setAfterDeploy] = useState(script?.runAfterDeploy ?? false);
  const [scheduled, setScheduled] = useState(script !== null && script.schedule !== null);
  const [cron, setCron] = useState(script?.schedule?.cron ?? PRESETS.night);
  const [zone, setZone] = useState(script?.schedule?.timeZone ?? getCalendars()[0]?.timeZone ?? "UTC");
  const cronWrong = scheduled && cronProblem(cron.trim()) !== null;
  const save = useCall(
    (api) =>
      api.pages.saveScript(target, index, {
        name: name.trim(),
        script: text,
        runAfterDeploy: afterDeploy,
        maxDurationSeconds: script?.maxDurationSeconds,
        schedule: scheduled ? { cron: cron.trim(), timeZone: zone.trim() } : null,
      }),
    { refresh, done: t("common.saved"), onDone: onClose },
  );
  const preset = Object.entries(PRESETS).find(([, value]) => value === cron.trim())?.[0] ?? "";
  return (
    <Sheet
      title={script === null ? t("work.scripts.add") : t("work.scripts.editTitle", { name: script.name })}
      onClose={onClose}
      footer={
        <Button
          label={t("common.save")}
          loading={save.isPending}
          disabled={name.trim() === "" || text.trim() === "" || cronWrong}
          onPress={() => save.mutate(undefined)}
        />
      }
    >
      <TextField
        label={t("work.scripts.name")}
        value={name}
        onChangeText={setName}
        autoFocus={script === null}
      />
      <TextField
        label={t("work.scripts.script")}
        hint={t("work.scripts.scriptHint")}
        value={text}
        onChangeText={setText}
        multiline
        tall
        mono
      />
      <Section>
        <SwitchRow
          title={t("work.scripts.afterDeploy")}
          subtitle={t("work.scripts.afterDeployHint")}
          value={afterDeploy}
          onChange={setAfterDeploy}
        />
        <Separator />
        <SwitchRow title={t("work.scripts.schedule")} value={scheduled} onChange={setScheduled} />
      </Section>
      {scheduled ? (
        <>
          <Chips
            options={(["hourly", "night", "weekly"] as const).map((key) => ({
              value: key as string,
              label: t(`work.scripts.presets.${key}`),
            }))}
            value={preset}
            onChange={(key) => setCron(PRESETS[key as keyof typeof PRESETS])}
          />
          <TextField
            label={t("work.scripts.cron")}
            hint={t("work.scripts.cronHint")}
            error={cronWrong ? t("work.scripts.cronInvalid") : null}
            value={cron}
            onChangeText={setCron}
            keyboardType="numbers-and-punctuation"
            mono
          />
          <TextField label={t("work.scripts.zone")} value={zone} onChangeText={setZone} />
        </>
      ) : null}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  facts: { gap: space.sm },
  output: { borderRadius: radius, padding: space.md },
  outputText: { fontFamily: monoFont, fontSize: 12, lineHeight: 17 },
});
