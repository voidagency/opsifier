import {
  DEFAULT_WATCH_RETENTION_DAYS,
  type ProjectWatch,
  readingsOf,
  type SecurityOverview,
  VULNERABILITY_SEVERITIES,
  type VulnerabilitySeverity,
  type WatchException,
  type WatchedNode,
  type WatchOpen,
  type WatchSettings,
  watchSettings,
} from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Download, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../lib/format";
import { errorMessage, useForm } from "../../lib/forms";
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  Field,
  FormBanner,
  Input,
  PageHeader,
  SectionIntro,
  Segmented,
  Select,
  Skeleton,
  Switch,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  toast,
} from "../../ui";
import { useCurrentUser } from "../auth/session";
import { SeverityCounts } from "../services/tabs/vulnerabilities/Severity";
import {
  allExceptionsQuery,
  formatDay,
  securityApi,
  securityKey,
  securityOverviewQuery,
  surveyState,
} from "./api";
import { ExceptionsTable } from "./ServiceWatch";

const summaryOf = (open: WatchOpen) => ({ total: open.total, bySeverity: open.counts, fixable: 0 });

const hourLabel = (hour: number) => `${String(hour).padStart(2, "0")}:00`;

/** What the server stands at: open vulnerabilities, the week's new ones, the oldest, the forgotten. */
function Totals({ overview }: { overview: SecurityOverview }) {
  const { t, i18n } = useTranslation("security");
  const { open, projects } = overview;
  const oldest = projects
    .filter((project) => project.open.oldestSince !== null)
    .sort((a, b) => (a.open.oldestSince ?? "").localeCompare(b.open.oldestSince ?? ""))[0];
  const never = projects.filter((project) => project.surveyedAt === null);
  const tiles = [
    {
      key: "open",
      label: t("page.totals.open"),
      value: String(open.total),
      detail: <SeverityCounts summary={summaryOf(open)} />,
    },
    {
      key: "week",
      label: t("page.totals.newThisWeek"),
      value: String(open.newThisWeek),
      detail: null,
    },
    {
      key: "oldest",
      label: t("page.totals.oldest"),
      value: open.oldestSince === null ? "--" : formatDay(open.oldestSince, i18n.language),
      detail: oldest === undefined ? null : <span className="font-mono">{oldest.projectName}</span>,
    },
    {
      key: "excepted",
      label: t("page.totals.excepted"),
      value: String(open.excepted),
      detail: null,
    },
    {
      key: "never",
      label: t("page.totals.never"),
      value: String(never.length),
      detail:
        never.length === 0 ? null : (
          <span className="font-mono [overflow-wrap:anywhere]">
            {never.map((project) => project.projectName).join(", ")}
          </span>
        ),
    },
  ];
  return (
    <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
      {tiles.map((tile) => (
        <div key={tile.key} className="grid content-start gap-1 rounded-sm border px-3 py-2">
          <dt className="text-xs text-muted">{tile.label}</dt>
          <dd className="text-lg font-medium tabular-nums">{tile.value}</dd>
          {tile.detail !== null && <dd className="text-sm text-muted">{tile.detail}</dd>}
        </div>
      ))}
    </dl>
  );
}

function LastSurvey({ project }: { project: ProjectWatch }) {
  const { t, i18n } = useTranslation("security");
  const survey = project.lastSurvey;
  if (survey === null) {
    return <Badge tone="busy">{t("page.neverSurveyed")}</Badge>;
  }
  const state = surveyState(survey);
  const tone =
    state === "done" ? "ok" : state === "running" ? "accent" : state === "nothing" ? "busy" : "bad";
  return (
    <span className="grid gap-0.5">
      <Badge tone={tone}>{t(`statuses.${state}`)}</Badge>
      <span className="text-xs text-muted">
        {formatDateTime(survey.finishedAt ?? survey.startedAt, i18n.language)}
      </span>
    </span>
  );
}

const MAX_UNREAD_NAMED = 3;

/** How many of its services were ever looked at. Without this, a project nobody read looks like a clean one. */
function ServicesRead({ project }: { project: ProjectWatch }) {
  const { t } = useTranslation("security");
  const readings = readingsOf(project);
  if (readings === null || readings.readable === 0) {
    return <span className="text-muted">--</span>;
  }
  const { read, readable, unread } = readings;
  // The server they are all on is said once, not after each of them.
  const nodes = new Set(unread.map(({ node }) => node));
  const [only = null] = nodes.size === 1 ? nodes : [];
  const names = unread
    .slice(0, MAX_UNREAD_NAMED)
    .map(({ serviceName, node }) =>
      node === null || node === only ? serviceName : `${serviceName} (${node})`,
    );
  const more = unread.length - names.length;
  return (
    <span className="grid gap-0.5">
      <span className="tabular-nums">{t("page.read", { read, count: readable })}</span>
      {names.length > 0 && (
        <span className="text-xs text-muted [overflow-wrap:anywhere]">
          {only === null
            ? t("page.unread", { services: names.join(", ") })
            : t("page.unreadOn", { node: only, services: names.join(", ") })}
          {more > 0 && ` ${t("service.more", { count: more })}`}
        </span>
      )}
    </span>
  );
}

function ProjectsTable({ overview }: { overview: SecurityOverview }) {
  const { t, i18n } = useTranslation("security");
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: securityKey });

  const survey = async (project: string) => {
    setBusy(project);
    try {
      await securityApi.survey(project);
      await refresh();
      toast.success(t("service.surveyStarted", { project }));
    } catch (failure) {
      toast.error(t("service.surveyFailed"), errorMessage(failure, t));
    } finally {
      setBusy(null);
    }
  };

  const watch = async (project: string, watched: boolean) => {
    setBusy(project);
    try {
      await securityApi.setWatched(project, watched);
      await refresh();
      toast.success(t(watched ? "page.watched" : "page.leftOut", { project }));
    } catch (failure) {
      toast.error(t("page.watchFailed"), errorMessage(failure, t));
    } finally {
      setBusy(null);
    }
  };

  if (overview.projects.length === 0) {
    return <p className="text-sm text-muted">{t("page.noProjects")}</p>;
  }

  return (
    <div className="overflow-x-auto">
      <Table aria-label={t("page.projects")} className="min-w-[1080px]">
        <THead>
          <TR>
            <TH>{t("columns.project")}</TH>
            <TH>{t("columns.open")}</TH>
            <TH>{t("columns.read")}</TH>
            <TH numeric>
              <span className="whitespace-normal">{t("columns.newThisWeek")}</span>
            </TH>
            <TH>
              <span className="whitespace-normal">{t("columns.oldest")}</span>
            </TH>
            <TH>{t("columns.lastSurvey")}</TH>
            <TH>{t("columns.next")}</TH>
            <TH>{t("columns.watched")}</TH>
            <TH className="text-right">
              <span className="sr-only">{t("columns.actions")}</span>
            </TH>
          </TR>
        </THead>
        <TBody>
          {overview.projects.map((project) => (
            <TR key={project.projectName}>
              <TD>
                <Link
                  to="/projects/$project"
                  params={{ project: project.projectName }}
                  className="font-mono hover:underline hover:underline-offset-4"
                >
                  {project.projectName}
                </Link>
              </TD>
              <TD className="min-w-[8rem]">
                <SeverityCounts summary={summaryOf(project.open)} />
                {project.open.excepted > 0 && (
                  <p className="text-xs text-muted">{t("page.excepted", { count: project.open.excepted })}</p>
                )}
              </TD>
              <TD className="min-w-[10.5rem] py-2">
                <ServicesRead project={project} />
              </TD>
              <TD numeric>{project.open.newThisWeek}</TD>
              <TD>
                {project.open.oldestSince === null
                  ? "--"
                  : formatDay(project.open.oldestSince, i18n.language)}
              </TD>
              <TD>
                <LastSurvey project={project} />
              </TD>
              <TD>
                {project.nextAt === null ? (
                  <span className="text-muted">{t("page.onRequest")}</span>
                ) : (
                  formatDateTime(project.nextAt, i18n.language)
                )}
              </TD>
              <TD>
                {project.ephemeral ? (
                  <span className="text-sm text-muted">{t("page.ephemeral")}</span>
                ) : (
                  <Switch
                    aria-label={t("page.watchProject", { project: project.projectName })}
                    checked={project.watched}
                    disabled={busy !== null}
                    onCheckedChange={(checked) => watch(project.projectName, checked)}
                  />
                )}
              </TD>
              <TD className="text-right">
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<RefreshCw aria-hidden="true" className="size-3.5" />}
                  pending={busy === project.projectName}
                  disabledReason={
                    project.lastSurvey?.status === "running" ? t("service.surveyRunning") : undefined
                  }
                  onClick={() => survey(project.projectName)}
                >
                  {t("page.surveyNow")}
                </Button>
              </TD>
            </TR>
          ))}
        </TBody>
      </Table>
    </div>
  );
}

/** A cell a spreadsheet must not take for a formula: what people write here is kept as text. */
function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

const CSV_COLUMNS = [
  "project",
  "service",
  "source",
  "advisory",
  "package",
  "installed_version",
  "location",
  "kind",
  "reason",
  "author",
  "created_at",
  "ends_at",
  "ended_at",
  "active",
] as const;

export function exceptionsCsv(exceptions: readonly WatchException[]): string {
  const rows = exceptions.map((exception) =>
    [
      exception.projectName,
      exception.serviceName,
      exception.source,
      exception.advisory,
      exception.packageName,
      exception.installedVersion,
      exception.location,
      exception.kind,
      exception.reason,
      exception.author ?? "",
      exception.createdAt,
      exception.endsAt,
      exception.endedAt ?? "",
      String(exception.active),
    ]
      .map(csvCell)
      .join(","),
  );
  return `${[CSV_COLUMNS.join(","), ...rows].join("\r\n")}\r\n`;
}

function download(name: string, text: string): void {
  // The mark at the start tells spreadsheets the file is UTF-8.
  const url = URL.createObjectURL(new Blob([`﻿${text}`], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function ExceptionsSection() {
  const { t, i18n } = useTranslation("security");
  const queryClient = useQueryClient();
  const [state, setState] = useState<"active" | "all">("active");
  const { data, isPending, isError, error, refetch } = useQuery(allExceptionsQuery(state));
  const [ending, setEnding] = useState<string | null>(null);

  const end = async (exception: WatchException) => {
    setEnding(exception.id);
    try {
      await securityApi.end(exception.projectName, exception.serviceName, exception.id);
      await queryClient.invalidateQueries({ queryKey: securityKey });
      await queryClient.invalidateQueries({
        queryKey: ["services", exception.projectName, exception.serviceName],
      });
      toast.success(t("service.ended", { advisory: exception.advisory }));
    } catch (failure) {
      toast.error(t("service.endFailed"), errorMessage(failure, t));
    } finally {
      setEnding(null);
    }
  };

  const items = data?.items ?? [];
  return (
    <section className="grid gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <SectionIntro
          pictogram="vulnerability"
          title={t("page.exceptions")}
          description={t("page.exceptionsDescription")}
        />
        <div className="flex flex-wrap items-center gap-3">
          <Segmented
            label={t("page.exceptionsShown")}
            value={state}
            onChange={setState}
            options={(["active", "all"] as const).map((value) => ({
              value,
              label: t(`page.exceptionsState.${value}`),
            }))}
          />
          <Button
            size="sm"
            icon={<Download aria-hidden="true" className="size-3.5" />}
            disabledReason={items.length === 0 ? t("page.exportNothing") : undefined}
            onClick={() =>
              download(`exceptions-${new Date().toISOString().slice(0, 10)}.csv`, exceptionsCsv(items))
            }
          >
            {t("page.export")}
          </Button>
        </div>
      </div>
      {isPending ? (
        <Skeleton className="h-16" />
      ) : isError ? (
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      ) : items.length === 0 ? (
        <p className="text-sm text-muted">{t(`page.noExceptions.${state}`)}</p>
      ) : (
        <ExceptionsTable
          exceptions={items}
          language={i18n.language}
          withService
          action={(exception) =>
            exception.active ? (
              <Button
                size="sm"
                variant="ghost"
                pending={ending === exception.id}
                disabled={ending !== null}
                onClick={() => end(exception)}
              >
                {t("service.end")}
              </Button>
            ) : null
          }
        />
      )}
    </section>
  );
}

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

function SettingsSection({ settings }: { settings: WatchSettings }) {
  const { t } = useTranslation(["security", "common"]);
  const queryClient = useQueryClient();
  const form = useForm({
    t,
    initialValues: {
      enabled: settings.enabled,
      windowStart: String(settings.windowStart),
      windowEnd: String(settings.windowEnd),
      alertSeverity: settings.alertSeverity as VulnerabilitySeverity,
      retentionDays: String(settings.retentionDays),
    },
    validate: (values) => {
      const problems: Partial<Record<"windowEnd" | "retentionDays", string>> = {};
      if (Number(values.windowEnd) <= Number(values.windowStart)) {
        problems.windowEnd = t("page.settings.windowOrder");
      }
      const days = Number(values.retentionDays);
      if (!Number.isInteger(days) || days < 30 || days > 3650) {
        problems.retentionDays = t("page.settings.retentionRange");
      }
      return problems;
    },
    onSubmit: async (values) => {
      const next = watchSettings.parse({
        enabled: values.enabled,
        windowStart: Number(values.windowStart),
        windowEnd: Number(values.windowEnd),
        alertSeverity: values.alertSeverity,
        retentionDays: Number(values.retentionDays),
      });
      await securityApi.saveSettings(next);
      await queryClient.invalidateQueries({ queryKey: securityKey });
      toast.success(t("page.settings.saved"));
    },
  });
  const { reset } = form;
  // biome-ignore lint/correctness/useExhaustiveDependencies: refilled when the stored settings change
  useEffect(() => {
    reset({
      enabled: settings.enabled,
      windowStart: String(settings.windowStart),
      windowEnd: String(settings.windowEnd),
      alertSeverity: settings.alertSeverity,
      retentionDays: String(settings.retentionDays),
    });
  }, [
    settings.enabled,
    settings.windowStart,
    settings.windowEnd,
    settings.alertSeverity,
    settings.retentionDays,
  ]);

  return (
    <section className="grid gap-4">
      <SectionIntro
        pictogram="settings"
        title={t("page.settings.title")}
        description={t("page.settings.description")}
      />
      <form className="grid max-w-[720px] gap-4" onSubmit={form.handleSubmit} noValidate>
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <Switch
          label={t("page.settings.enabled")}
          hint={t("page.settings.enabledHint")}
          checked={form.values.enabled}
          onCheckedChange={(checked) => form.set("enabled", checked)}
        />
        <div className="grid items-start gap-4 sm:grid-cols-2">
          <Field label={t("page.settings.windowStart")} hint={t("page.settings.windowHint")}>
            <Select
              value={form.values.windowStart}
              onValueChange={(value) => form.set("windowStart", value)}
              options={HOURS.map((hour) => ({ value: String(hour), label: hourLabel(hour) }))}
            />
          </Field>
          <Field
            label={t("page.settings.windowEnd")}
            hint={t("page.settings.windowEndHint")}
            error={form.errors.windowEnd}
          >
            <Select
              value={form.values.windowEnd}
              onValueChange={(value) => form.set("windowEnd", value)}
              options={HOURS.map((hour) => ({ value: String(hour + 1), label: hourLabel(hour + 1) }))}
            />
          </Field>
          <Field label={t("page.settings.alertSeverity")} hint={t("page.settings.alertSeverityHint")}>
            <Select
              value={form.values.alertSeverity}
              onValueChange={(value) => form.set("alertSeverity", value as VulnerabilitySeverity)}
              options={VULNERABILITY_SEVERITIES.map((severity) => ({
                value: severity,
                label: t(`page.settings.severities.${severity}`),
              }))}
            />
          </Field>
          <Field
            label={t("page.settings.retentionDays")}
            hint={t("page.settings.retentionHint", { days: DEFAULT_WATCH_RETENTION_DAYS })}
            error={form.errors.retentionDays}
          >
            <Input {...form.field("retentionDays")} mono inputMode="numeric" className="w-28" />
          </Field>
        </div>
        <div>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t("page.settings.save")}
          </Button>
        </div>
      </form>
    </section>
  );
}

/** The panel's other servers, each looked at once an administrator says so: a scan takes room there. */
function OtherServers({ nodes }: { nodes: readonly WatchedNode[] }) {
  const { t } = useTranslation("security");
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const watch = async (node: string, watched: boolean) => {
    setBusy(node);
    try {
      queryClient.setQueryData(
        securityOverviewQuery.queryKey,
        await securityApi.setNodeWatched(node, watched),
      );
      await queryClient.invalidateQueries({ queryKey: securityKey });
      toast.success(t(watched ? "page.nodes.on" : "page.nodes.off", { node }));
    } catch (failure) {
      toast.error(t("page.nodes.failed"), errorMessage(failure, t));
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="grid gap-4">
      <SectionIntro
        pictogram="node"
        title={t("page.nodes.title")}
        description={t("page.nodes.description")}
      />
      <div className="grid gap-3">
        {nodes.map(({ name, watched }) => (
          <Switch
            key={name}
            label={t("page.nodes.watch", { node: name })}
            checked={watched}
            disabled={busy !== null}
            onCheckedChange={(checked) => void watch(name, checked)}
          />
        ))}
      </div>
    </section>
  );
}

/** What stops or slows the watch right now, said once at the top. */
function Notices({ overview }: { overview: SecurityOverview }) {
  const { t, i18n } = useTranslation("security");
  const notices: Array<{ key: string; tone: "info" | "warning"; text: string }> = [];
  if (!overview.settings.enabled) {
    notices.push({ key: "off", tone: "warning", text: t("page.off") });
  }
  if (overview.running !== null) {
    notices.push({
      key: "running",
      tone: "info",
      text:
        overview.running.reason === null
          ? t("page.running", {
              project: overview.running.projectName,
              when: formatDateTime(overview.running.startedAt, i18n.language),
            })
          : t("page.runningWaits", {
              project: overview.running.projectName,
              reason: overview.running.reason,
            }),
    });
  }
  if (overview.heldBack !== null) {
    notices.push({ key: "held", tone: "warning", text: t("page.heldBack", { reason: overview.heldBack }) });
  }
  if (overview.silent !== undefined && overview.silent.count > 0) {
    const { count, names } = overview.silent;
    notices.push({
      key: "silent",
      tone: "warning",
      text: t("page.silent", { count, servers: names.join(", ") }),
    });
  }
  const unwatched = (overview.nodes ?? []).filter(({ watched }) => !watched).map(({ name }) => name);
  if (unwatched.length > 0) {
    notices.push({
      key: "nodes",
      tone: "info",
      text: t("page.nodesOff", { count: unwatched.length, servers: unwatched.join(", ") }),
    });
  }
  if (notices.length === 0) {
    return null;
  }
  return (
    <div className="grid gap-2">
      {notices.map((notice) => (
        <FormBanner key={notice.key} tone={notice.tone}>
          {notice.text}
        </FormBanner>
      ))}
    </div>
  );
}

/**
 * The security watch of every project, for the server's administrators: what is open, what is new
 * this week, the oldest untreated, the projects never surveyed, the exceptions and the settings.
 */
export function SecurityPage() {
  const { t } = useTranslation(["security", "common"]);
  const user = useCurrentUser();
  const admin = user?.role === "admin";
  const { data, isPending, isError, error, refetch } = useQuery({ ...securityOverviewQuery, enabled: admin });

  if (user !== null && !admin) {
    return (
      <EmptyState
        className="px-4 py-6 md:px-6 lg:px-8"
        illustration="not-found"
        title={t("page.restricted.title")}
        description={t("page.restricted.description")}
      />
    );
  }

  const settings = data?.settings;
  return (
    <>
      <PageHeader
        title={t("page.title")}
        description={
          settings === undefined
            ? t("page.description")
            : settings.enabled
              ? t("page.schedule", {
                  start: hourLabel(settings.windowStart),
                  end: hourLabel(settings.windowEnd),
                  days: settings.retentionDays,
                })
              : t("page.description")
        }
      />
      <div className="grid grid-cols-[minmax(0,1fr)] gap-8 px-4 py-6 md:px-6 lg:px-8">
        {isPending ? (
          <div className="grid gap-3">
            <Skeleton className="h-20" />
            <Skeleton className="h-40" />
          </div>
        ) : isError ? (
          <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
        ) : (
          <>
            <Notices overview={data} />
            <Totals overview={data} />
            <section className="grid gap-4">
              <SectionIntro
                pictogram="node"
                title={t("page.projects")}
                description={t("page.projectsDescription")}
              />
              <ProjectsTable overview={data} />
            </section>
            <ExceptionsSection />
            <SettingsSection settings={data.settings} />
            {data.nodes !== undefined && data.nodes.length > 0 && <OtherServers nodes={data.nodes} />}
          </>
        )}
      </div>
    </>
  );
}
