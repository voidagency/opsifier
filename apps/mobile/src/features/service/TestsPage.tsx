import type { ServiceRef } from "@opsifier/client";
import {
  type FoundPage,
  foundPages,
  foundPoints,
  MAX_TEST_PATHS,
  type ReadyOutcome,
  readyCheckName,
  readyPointName,
  readyReasonText,
  type SeenProblem,
  type SiteTestSettings,
  siteTestSettings,
  type TestRun,
  type TestRunDetail,
} from "@opsifier/contract";
import { useState } from "react";
import { type Translate, useI18n } from "../../i18n/I18nProvider";
import { formatDuration, formatRelative } from "../../lib/format";
import { pictureUrl } from "../../lib/picture-url";
import { useCall, useFollowAction, useMay, useServerQuery } from "../../state/use-server-query";
import { Banner, Button, ErrorView, Loading, Muted, Row, Section, StatusDot } from "../../ui/components";
import { SwitchRow, TextField } from "../../ui/kit/fields";
import { Pictures } from "../../ui/kit/Pictures";
import { QueryPart } from "../../ui/kit/QueryPart";
import { PulledScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { Sheet } from "../../ui/kit/sheet";
import { serviceKey } from "./keys";

/** Opens the pages of a service in a real browser, on the server, and shows what they looked like. */
export function TestsPage({ target }: { target: ServiceRef }) {
  const { t, language } = useI18n();
  const may = useMay();
  const follow = useFollowAction();
  const [editing, setEditing] = useState(false);
  const [shown, setShown] = useState<TestRun | null>(null);
  const tests = useServerQuery(serviceKey("tests", target), (api) => api.tests.read(target));
  const refresh = [serviceKey("tests", target)];
  const start = useCall((api) => api.tests.start(target, { kind: "pages" }), { refresh, onDone: follow });
  const save = useCall((api, next: SiteTestSettings) => api.tests.saveSettings(target, next), {
    refresh,
    done: t("common.saved"),
    onDone: () => setEditing(false),
  });
  const maySave = may("saveTestSettings", target.project);
  const aboutRun = (run: TestRun) =>
    [
      formatRelative(run.startedAt, language),
      formatDuration(run.durationMs, language),
      run.check !== null
        ? t(run.status === "failed" ? "work.tests.pointsFailed" : "work.tests.pointsPassed")
        : run.counts.failed > 0
          ? t("work.tests.failed", { count: run.counts.failed })
          : t("work.tests.passed"),
      run.warnings === 0 ? null : t("work.tests.warnings", { count: run.warnings }),
    ]
      .filter((part) => part !== null)
      .join(" · ");
  const nameOf = (run: TestRun) =>
    run.check !== null
      ? readyCheckName(run.check, language)
      : t(run.kind === "pages" ? "work.tests.pagesKind" : "work.tests.suite");
  return (
    <PulledScreen queries={[tests]}>
      <Muted>{t("work.tests.lead")}</Muted>
      <QueryPart query={tests}>
        {(data) => (
          <>
            {data.pagesUnavailable === null ? null : (
              <Banner tone="off" text={t(`work.tests.unavailable.${data.pagesUnavailable}`)} />
            )}
            {data.pagesUnavailable === null && may("startTestRun", target.project) ? (
              <Button
                label={t("work.tests.check")}
                loading={start.isPending}
                onPress={() => start.mutate(undefined)}
              />
            ) : null}
            <Section title={t("work.tests.pages")}>
              <Row
                title={data.settings.paths.join("  ")}
                subtitle={maySave ? t("work.tests.editPages") : undefined}
                onPress={maySave ? () => setEditing(true) : undefined}
              />
            </Section>
            <Section>
              <SwitchRow
                title={t("work.tests.afterDeploy")}
                subtitle={t("work.tests.afterDeployHint")}
                value={data.settings.afterDeploy}
                onChange={(afterDeploy) => save.mutate({ ...data.settings, afterDeploy })}
                disabled={!maySave || save.isPending}
              />
            </Section>
            {data.latest === null ? (
              <Muted>{t("work.tests.never")}</Muted>
            ) : (
              <Section
                title={
                  data.latest.check === null
                    ? t("work.tests.last")
                    : `${t("work.tests.last")} · ${nameOf(data.latest)}`
                }
                footer={aboutRun(data.latest)}
              >
                <RunPages target={target} run={data.latest} />
              </Section>
            )}
            {data.runs.length < 2 ? null : (
              <Section title={t("work.tests.earlier")}>
                <Rows items={data.runs.filter((run) => run.id !== data.latest?.id)} keyOf={(run) => run.id}>
                  {(run) => (
                    <Row
                      title={nameOf(run)}
                      subtitle={aboutRun(run)}
                      left={<StatusDot tone={run.status === "failed" ? "bad" : "ok"} />}
                      onPress={() => setShown(run)}
                    />
                  )}
                </Rows>
              </Section>
            )}
            {editing ? (
              <EditPages
                settings={data.settings}
                saving={save.isPending}
                onSave={(paths) => save.mutate({ ...data.settings, paths })}
                onClose={() => setEditing(false)}
              />
            ) : null}
            {shown === null ? null : (
              <EarlierRun
                target={target}
                run={shown}
                name={nameOf(shown)}
                about={aboutRun(shown)}
                onClose={() => setShown(null)}
              />
            )}
          </>
        )}
      </QueryPart>
    </PulledScreen>
  );
}

/** A problem in a sentence, with where it was seen when that is not everywhere. */
function problemText(t: Translate, problem: SeenProblem, screens: number): string {
  const [screen] = problem.screens;
  return [
    t(`work.tests.problems.${problem.code}`, { status: problem.status ?? "" }),
    problem.count > 1 ? t("work.tests.times", { count: problem.count }) : null,
    screens > 1 && problem.screens.length === 1
      ? t(`work.tests.only.${screen === "phone" ? "phone" : "desktop"}`)
      : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
}

const POINT_TONES = {
  failed: "bad",
  undone: "bad",
  warned: "busy",
  passed: "ok",
  skipped: "off",
} as const satisfies Record<ReadyOutcome, string>;

/** What a ready-made check says: each point once, why it came to that, and what was seen of it. */
function RunPoints({ run }: { run: TestRunDetail }) {
  const { t, language } = useI18n();
  return (
    <Rows items={foundPoints(run.tests)} keyOf={(point) => `${point.code}:${point.page}:${point.only}`}>
      {(point) => (
        <Row
          title={readyPointName(point, language)}
          subtitle={
            [
              point.only === null ? null : t(`work.tests.only.${point.only}`),
              point.reason === null ? null : readyReasonText(point.reason, language),
              ...new Set(point.seen),
            ]
              .filter((part) => part !== null)
              .join("\n") || undefined
          }
          left={<StatusDot tone={POINT_TONES[point.outcome]} />}
        />
      )}
    </Rows>
  );
}

/** What a run found: page by page, point by point, or test by test for a suite. */
function RunPages({ target, run }: { target: ServiceRef; run: TestRunDetail }) {
  const { t } = useI18n();
  const [open, setOpen] = useState<FoundPage | null>(null);
  if (run.check !== null) {
    return <RunPoints run={run} />;
  }
  if (run.kind === "suite") {
    return (
      <Rows items={run.tests.map((test, index) => ({ test, index }))} keyOf={(one) => String(one.index)}>
        {({ test }) => (
          <Row
            title={test.title}
            subtitle={[test.project, test.errors[0]?.split("\n", 1)[0]].filter(Boolean).join(" · ")}
            left={
              <StatusDot
                tone={{ passed: "ok", failed: "bad", flaky: "busy", skipped: "off" }[test.status] as "ok"}
              />
            }
          />
        )}
      </Rows>
    );
  }
  return (
    <>
      <Rows items={foundPages(run.tests)} keyOf={(page) => page.path}>
        {(page) => (
          <Row
            title={page.path}
            subtitle={
              page.problems.length === 0
                ? (page.views.find((view) => view.page?.title != null)?.page?.title ?? undefined)
                : page.problems.map((problem) => problemText(t, problem, page.views.length)).join("\n")
            }
            left={<StatusDot tone={page.failed ? "bad" : page.problems.length > 0 ? "busy" : "ok"} />}
            onPress={() => setOpen(page)}
          />
        )}
      </Rows>
      {open === null ? null : (
        <PageSheet target={target} run={run.id} page={open} onClose={() => setOpen(null)} />
      )}
    </>
  );
}

function PageSheet({
  target,
  run,
  page,
  onClose,
}: {
  target: ServiceRef;
  run: string;
  page: FoundPage;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <Sheet title={page.path} onClose={onClose}>
      {page.views.map((view) => (
        <Section
          key={view.project}
          title={t(`work.tests.screens.${view.project === "phone" ? "phone" : "desktop"}`)}
        >
          {view.pictures.map((picture) => (
            <Picture key={picture.file} target={target} run={run} file={picture.file} label={page.path} />
          ))}
          <Rows
            items={view.problems.map((problem, index) => ({ problem, index }))}
            keyOf={(one) => String(one.index)}
            empty={t("work.tests.noProblem")}
          >
            {({ problem }) => (
              <Row
                title={problemText(t, { ...problem, screens: [] }, 1)}
                subtitle={[problem.detail, problem.url].filter((part) => part !== null).join("\n")}
                left={<StatusDot tone={problem.level === "error" ? "bad" : "busy"} />}
              />
            )}
          </Rows>
        </Section>
      ))}
    </Sheet>
  );
}

/** One picture of a run, which only somebody signed in to the panel may read. */
function Picture({
  target,
  run,
  file,
  label,
}: {
  target: ServiceRef;
  run: string;
  file: string;
  label: string;
}) {
  const { t } = useI18n();
  const picture = useServerQuery(
    [...serviceKey("test-picture", target), run, file],
    async (api, signal) => pictureUrl(await api.tests.file(target, run, file, signal)),
    { staleTime: Number.POSITIVE_INFINITY },
  );
  if (picture.isError) {
    return <Muted>{t("work.tests.noPicture")}</Muted>;
  }
  return picture.data === undefined ? <Loading /> : <Pictures urls={[picture.data]} label={label} />;
}

function EarlierRun({
  target,
  run,
  name,
  about,
  onClose,
}: {
  target: ServiceRef;
  run: TestRun;
  name: string;
  about: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const detail = useServerQuery([...serviceKey("test-run", target), run.id], (api) =>
    api.tests.run(target, run.id),
  );
  return (
    <Sheet title={name} onClose={onClose}>
      <Muted>{about}</Muted>
      {detail.isError ? <ErrorView error={detail.error} onRetry={() => detail.refetch()} /> : null}
      {detail.isPending ? <Loading /> : null}
      {detail.data === undefined ? null : (
        <Section>
          <RunPages target={target} run={detail.data} />
        </Section>
      )}
    </Sheet>
  );
}

function EditPages({
  settings,
  saving,
  onSave,
  onClose,
}: {
  settings: SiteTestSettings;
  saving: boolean;
  onSave: (paths: string[]) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [text, setText] = useState(settings.paths.join("\n"));
  const paths = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const checked = siteTestSettings.safeParse({ ...settings, paths });
  return (
    <Sheet
      title={t("work.tests.editPages")}
      onClose={onClose}
      footer={
        <Button
          label={t("common.save")}
          loading={saving}
          disabled={!checked.success}
          onPress={() => onSave(paths)}
        />
      }
    >
      <TextField
        label={t("work.tests.pages")}
        hint={t("work.tests.pagesHint")}
        error={checked.success ? null : t("work.tests.pagesInvalid", { count: MAX_TEST_PATHS })}
        value={text}
        onChangeText={setText}
        multiline
        mono
        autoFocus
        keyboardType="url"
      />
    </Sheet>
  );
}
