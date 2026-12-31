import {
  clockIn,
  defaultQuietHours,
  type PipelineProjectEntry,
  type PipelineSettings,
  type QuietHours,
  quietHours,
} from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useId, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../lib/format";
import { errorMessage, useForm } from "../../lib/forms";
import {
  Badge,
  Button,
  Checkbox,
  ErrorState,
  Field,
  FormBanner,
  Input,
  SectionIntro,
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
import { pipelineApi, pipelineQuery, refreshPipeline } from "./api";

const DAYS = [1, 2, 3, 4, 5, 6, 7] as const;
/** 1 January 2024 was a Monday. */
const dayName = (day: number, language: string): string =>
  new Intl.DateTimeFormat(language, { weekday: "short", timeZone: "UTC" }).format(Date.UTC(2024, 0, day));

const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The time it is there, or null for a zone that this browser does not know. */
function timeIn(timeZone: string): string | null {
  try {
    const { minute } = clockIn(timeZone, Date.now());
    const two = (value: number) => String(value).padStart(2, "0");
    return `${two(Math.floor(minute / 60))}:${two(minute % 60)}`;
  } catch {
    return null;
  }
}

interface Values extends Record<string, unknown> {
  on: boolean;
  /** Whether there are hours at which nothing is put in place. */
  waits: boolean;
  days: number[];
  from: string;
  to: string;
  timeZone: string;
}

/** Until somebody has decided otherwise, a pipeline is meant to work while nobody does. */
function valuesOf({ on, quietHours: saved, changedAt }: PipelineSettings): Values {
  return {
    on,
    waits: saved !== null || changedAt === null,
    ...(saved ?? defaultQuietHours(browserTimeZone())),
  };
}

const isSame = (one: QuietHours | null, other: QuietHours | null): boolean =>
  one?.from === other?.from &&
  one?.to === other?.to &&
  one?.timeZone === other?.timeZone &&
  one?.days.join() === other?.days.join();

function SettingsForm({ settings }: { settings: PipelineSettings }) {
  const { t, i18n } = useTranslation(["pipeline", "common"]);
  const queryClient = useQueryClient();
  const zoneList = useId();
  const zones = useMemo(() => Intl.supportedValuesOf("timeZone"), []);
  const form = useForm<Values>({
    t,
    initialValues: valuesOf(settings),
    validate: ({ waits, days, from, to, timeZone }) => {
      const checked = quietHours.safeParse({ days, from, to, timeZone });
      const errors: Partial<Record<"days" | "from" | "to" | "timeZone", string>> = {};
      for (const { path } of waits && !checked.success ? checked.error.issues : []) {
        const field = path[0] as keyof typeof errors;
        errors[field] ??= t(`errors.${field}`);
      }
      return errors;
    },
    onSubmit: async ({ on, waits, days, from, to, timeZone }) => {
      const hours = waits ? { days, from, to, timeZone } : null;
      // Only what was changed here: of the rest, somebody may have decided otherwise since this page was read.
      const change = {
        ...(on === settings.on ? {} : { on }),
        ...(isSame(hours, settings.quietHours) ? {} : { quietHours: hours }),
      };
      const isChanged = Object.keys(change).length > 0;
      if (isChanged) {
        queryClient.setQueryData(pipelineQuery.queryKey, await pipelineApi.save(change));
      }
      await refreshPipeline(queryClient);
      toast.success(t(isChanged ? "panel.saved" : "panel.same"));
    },
  });
  const { reset } = form;
  useEffect(() => reset(valuesOf(settings)), [settings, reset]);
  const { on, waits, days, timeZone } = form.values;
  const now = timeIn(timeZone);

  return (
    <form onSubmit={form.handleSubmit} className="grid max-w-[640px] gap-5">
      {form.banner && <FormBanner>{form.banner}</FormBanner>}
      {settings.on && settings.quietNow && <FormBanner tone="info">{t("panel.quietNow")}</FormBanner>}
      <Switch
        label={t("panel.switch")}
        hint={t("panel.switchHint")}
        checked={on}
        onCheckedChange={(next) => form.set("on", next)}
      />
      <Switch
        label={t("panel.waits")}
        hint={t("panel.waitsHint")}
        checked={waits}
        onCheckedChange={(next) => form.set("waits", next)}
      />
      {waits && (
        <div className="grid gap-4 border-l pl-4">
          <fieldset className="grid gap-2">
            <legend className="text-sm font-medium">{t("panel.days")}</legend>
            <div className="flex flex-wrap gap-x-4 gap-y-2">
              {DAYS.map((day) => (
                <Checkbox
                  key={day}
                  label={dayName(day, i18n.language)}
                  checked={days.includes(day)}
                  onChange={(event) =>
                    form.set(
                      "days",
                      event.currentTarget.checked
                        ? [...days, day].sort((one, other) => one - other)
                        : days.filter((known) => known !== day),
                    )
                  }
                />
              ))}
            </div>
            {form.errors.days && <p className="text-xs text-bad">{form.errors.days}</p>}
          </fieldset>
          <div className="grid items-start gap-4 sm:grid-cols-[9rem_9rem_minmax(0,1fr)]">
            <Field label={t("panel.from")} error={form.errors.from} hint={t("panel.fromHint")}>
              <Input {...form.field("from")} type="time" />
            </Field>
            <Field label={t("panel.to")} error={form.errors.to} hint={t("panel.toHint")}>
              <Input {...form.field("to")} type="time" />
            </Field>
            <Field
              label={t("panel.timeZone")}
              error={form.errors.timeZone}
              hint={now === null ? t("panel.timeZoneHint") : t("panel.timeThere", { time: now })}
            >
              <Input {...form.field("timeZone")} mono autoComplete="off" spellCheck={false} list={zoneList} />
              <datalist id={zoneList}>
                {zones.map((zone) => (
                  <option key={zone} value={zone} />
                ))}
              </datalist>
            </Field>
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="primary" pending={form.pending}>
          {t("panel.save")}
        </Button>
        {settings.changedBy !== null && settings.changedAt !== null && (
          <span className="text-xs text-muted">
            {t("changed", {
              by: settings.changedBy,
              when: formatDateTime(settings.changedAt, i18n.language),
            })}
          </span>
        )}
      </div>
    </form>
  );
}

function ProjectRow({ entry, panelOn }: { entry: PipelineProjectEntry; panelOn: boolean }) {
  const { t } = useTranslation("pipeline");
  const { projectName, on, stop, staging, production } = entry;
  const state = stop !== null ? "stopped" : !on ? "off" : panelOn ? "on" : "panelOff";
  return (
    <TR>
      <TD>
        <Link
          to="/projects/$project/settings"
          params={{ project: projectName }}
          hash="pipeline"
          className="font-mono text-sm hover:underline"
        >
          {projectName}
        </Link>
      </TD>
      <TD>
        <Badge tone={state === "on" ? "ok" : state === "stopped" ? "busy" : "off"}>
          {t(`states.${state}`)}
        </Badge>
      </TD>
      <TD className="text-xs text-muted">{staging.join(", ") || t("panel.none")}</TD>
      <TD className="text-xs text-muted">{production.join(", ") || t("panel.none")}</TD>
    </TR>
  );
}

/** Whether programs may deliver on this panel at all, when, and in which projects. */
export function PipelinePage() {
  const { t } = useTranslation(["pipeline", "common"]);
  const { data, isPending, isError, error, refetch } = useQuery(pipelineQuery);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-8 px-4 py-6 md:px-6 lg:px-8">
      <section className="grid grid-cols-1 gap-4" aria-label={t("title")}>
        <SectionIntro pictogram="deployment" title={t("title")} description={t("description")} />
        {isPending ? (
          <Skeleton className="h-40" />
        ) : isError ? (
          <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
        ) : (
          <SettingsForm settings={data} />
        )}
      </section>
      {data !== undefined && (
        <section className="grid grid-cols-1 gap-3" aria-label={t("panel.projects")}>
          <SectionIntro
            pictogram="template"
            title={t("panel.projects")}
            description={t("panel.projectsHint")}
          />
          {data.projects.length === 0 ? (
            <p className="text-sm text-muted">{t("panel.noProject")}</p>
          ) : (
            <Table>
              <THead>
                <TR>
                  <TH>{t("panel.project")}</TH>
                  <TH>{t("panel.state")}</TH>
                  <TH>{t("environments.staging")}</TH>
                  <TH>{t("environments.production")}</TH>
                </TR>
              </THead>
              <TBody>
                {data.projects.map((entry) => (
                  <ProjectRow key={entry.projectName} entry={entry} panelOn={data.on} />
                ))}
              </TBody>
            </Table>
          )}
        </section>
      )}
    </div>
  );
}
