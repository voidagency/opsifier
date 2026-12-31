import type { VulnerabilityFinding, WatchException, WatchFinding } from "@opsifier/contract";
import { VULNERABILITY_SEVERITIES } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  Badge,
  Button,
  FormBanner,
  SectionIntro,
  Table,
  TBody,
  TD,
  TH,
  THead,
  Tooltip,
  TR,
  toast,
} from "../../ui";
import { useProjectRole } from "../auth/identity";
import { SeverityLabel } from "../services/tabs/vulnerabilities/Severity";
import { AcceptRiskDialog, type RiskTarget } from "./AcceptRiskDialog";
import {
  formatDay,
  imageDiffQuery,
  projectWatchKey,
  projectWatchQuery,
  securityApi,
  securityKey,
  serviceExceptionsQuery,
  serviceWatchKey,
  surveyState,
} from "./api";

/** Enough to act on: the rest is in the list of the scan below. */
const SHOWN = 10;

const worstFirst = (findings: readonly WatchFinding[]) =>
  [...findings].sort(
    (a, b) =>
      VULNERABILITY_SEVERITIES.indexOf(a.severity) - VULNERABILITY_SEVERITIES.indexOf(b.severity) ||
      a.advisory.localeCompare(b.advisory),
  );

const sameTarget = (exception: WatchException, finding: VulnerabilityFinding) =>
  exception.active &&
  exception.source === "image" &&
  exception.advisory === finding.id &&
  exception.packageName === finding.packageName &&
  exception.installedVersion === finding.installedVersion;

/** A vulnerability left out until a day: two short lines, so that it takes no more room than a button. */
function ExceptedMark({ exception }: { exception: WatchException }) {
  const { t, i18n } = useTranslation("security");
  return (
    <Tooltip content={exception.reason}>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: focusable so the reason shows to the keyboard too */}
      <span tabIndex={0} className="inline-grid justify-items-end gap-0.5 text-right">
        <Badge tone="off">{t(`kinds.${exception.kind}`)}</Badge>
        <span className="text-xs whitespace-nowrap text-muted">
          {t("accept.until", { date: formatDay(exception.endsAt, i18n.language) })}
        </span>
      </span>
    </Tooltip>
  );
}

/** Where the project's survey stands, and the button that runs it again. */
function SurveyLine({ project, readOnly }: { project: string; readOnly: string | undefined }) {
  const { t, i18n } = useTranslation("security");
  const queryClient = useQueryClient();
  const { data } = useQuery(projectWatchQuery(project));
  const [starting, setStarting] = useState(false);
  if (data === undefined) {
    return null;
  }
  const survey = data.lastSurvey;
  const running = survey?.status === "running";

  const start = async () => {
    setStarting(true);
    try {
      await securityApi.survey(project);
      await queryClient.invalidateQueries({ queryKey: projectWatchKey(project) });
      toast.success(t("service.surveyStarted", { project }));
    } catch (failure) {
      toast.error(t("service.surveyFailed"), errorMessage(failure, t));
    } finally {
      setStarting(false);
    }
  };

  const facts: string[] = [];
  if (survey === null) {
    facts.push(t("service.never"));
  } else if (running) {
    const when = formatDateTime(survey.startedAt, i18n.language);
    facts.push(
      survey.reason === null
        ? t("service.running", { when })
        : t("service.waiting", { when, reason: survey.reason }),
    );
  } else {
    facts.push(
      t("service.last", {
        status: t(`statuses.${surveyState(survey)}`),
        when: formatDateTime(survey.finishedAt ?? survey.startedAt, i18n.language),
      }),
    );
  }
  if (data.ephemeral) {
    facts.push(t("service.ephemeral"));
  } else if (!data.watched) {
    facts.push(t("service.notWatched"));
  } else if (data.nextAt !== null) {
    facts.push(t("service.next", { when: formatDateTime(data.nextAt, i18n.language) }));
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-sm border px-3 py-2">
      <p className="text-sm">{facts.join(" ")}</p>
      <Button
        size="sm"
        icon={<RefreshCw aria-hidden="true" className="size-3.5" />}
        tooltip={t("service.surveyHint")}
        pending={starting}
        disabledReason={readOnly ?? (running ? t("service.surveyRunning") : undefined)}
        onClick={start}
      >
        {survey === null ? t("page.surveyNow") : t("service.survey")}
      </Button>
    </div>
  );
}

/** What the newest scan found that the one before did not, and what it no longer found. */
function NewSinceLastSurvey({
  project,
  service,
  onAccept,
}: {
  project: string;
  service: string;
  /** Absent for somebody who may only read the project. */
  onAccept: ((target: RiskTarget) => void) | undefined;
}) {
  const { t, i18n } = useTranslation("security");
  const { data } = useQuery(imageDiffQuery(project, service));
  if (data === undefined || data.to === null) {
    return null;
  }
  const { from, to } = data;
  const heading = <h3 className="text-sm font-medium">{t("service.newTitle")}</h3>;
  if (from === null) {
    return (
      <div className="grid gap-1">
        {heading}
        <p className="text-sm text-muted">{t("service.first")}</p>
      </div>
    );
  }
  const when = formatDateTime(from.at, i18n.language);
  if (data.new.length === 0 && data.fixed.length === 0) {
    return (
      <div className="grid gap-1">
        {heading}
        <p className="text-sm text-muted">{t("service.same", { when })}</p>
      </div>
    );
  }
  const fresh = worstFirst(data.new);
  const shown = fresh.slice(0, SHOWN);
  const fixed = worstFirst(data.fixed);
  const fixedNames = fixed.slice(0, SHOWN).map((finding) => `${finding.advisory} (${finding.packageName})`);
  return (
    <div className="grid gap-3">
      {heading}
      <p className="text-sm">{t("service.gap", { new: data.new.length, fixed: data.fixed.length, when })}</p>
      {to.partial && <FormBanner tone="info">{t("service.partial")}</FormBanner>}
      {shown.length > 0 && (
        <div className="overflow-x-auto">
          <Table aria-label={t("service.newTitle")} className="min-w-[640px]">
            <THead>
              <TR>
                <TH>{t("columns.severity")}</TH>
                <TH>{t("columns.advisory")}</TH>
                <TH>{t("columns.package")}</TH>
                <TH>{t("columns.fixed")}</TH>
                {onAccept !== undefined && (
                  <TH className="text-right">
                    <span className="sr-only">{t("columns.actions")}</span>
                  </TH>
                )}
              </TR>
            </THead>
            <TBody>
              {shown.map((finding) => (
                <TR key={finding.key}>
                  <TD>
                    <SeverityLabel severity={finding.severity} />
                  </TD>
                  <TD mono>{finding.advisory}</TD>
                  <TD>
                    <span className="font-mono text-xs [overflow-wrap:anywhere]">
                      {finding.packageName} {finding.installedVersion}
                    </span>
                  </TD>
                  <TD mono>{finding.fixedVersion ?? "--"}</TD>
                  {onAccept !== undefined && (
                    <TD className="text-right">
                      {finding.exception === null ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            onAccept({
                              advisory: finding.advisory,
                              packageName: finding.packageName,
                              installedVersion: finding.installedVersion,
                            })
                          }
                        >
                          {t("accept.action")}
                        </Button>
                      ) : (
                        <ExceptedMark exception={finding.exception} />
                      )}
                    </TD>
                  )}
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      )}
      {fresh.length > shown.length && (
        <p className="text-sm text-muted">{t("service.moreNew", { count: fresh.length - shown.length })}</p>
      )}
      {fixed.length > 0 && (
        <p className="text-sm text-muted">
          {t("service.fixedList", {
            list:
              fixed.length > SHOWN
                ? `${fixedNames.join(", ")} ${t("service.more", { count: fixed.length - SHOWN })}`
                : fixedNames.join(", "),
          })}
        </p>
      )}
    </div>
  );
}

/** The service's exceptions, those in force first, each with the way to end it now. */
function ServiceExceptions({
  project,
  service,
  readOnly,
}: {
  project: string;
  service: string;
  readOnly: string | undefined;
}) {
  const { t, i18n } = useTranslation("security");
  const queryClient = useQueryClient();
  const { data } = useQuery(serviceExceptionsQuery(project, service));
  const [ending, setEnding] = useState<string | null>(null);
  const items = data?.items ?? [];
  if (items.length === 0) {
    return null;
  }
  const end = async (exception: WatchException) => {
    setEnding(exception.id);
    try {
      await securityApi.end(project, service, exception.id);
      await queryClient.invalidateQueries({ queryKey: securityKey });
      await queryClient.invalidateQueries({ queryKey: ["services", project, service] });
      toast.success(t("service.ended", { advisory: exception.advisory }));
    } catch (failure) {
      toast.error(t("service.endFailed"), errorMessage(failure, t));
    } finally {
      setEnding(null);
    }
  };
  const sorted = [...items].sort((a, b) => Number(b.active) - Number(a.active));
  return (
    <div className="grid gap-3">
      <h3 className="text-sm font-medium">{t("service.exceptionsTitle")}</h3>
      <ExceptionsTable
        exceptions={sorted}
        language={i18n.language}
        action={(exception) =>
          exception.active && readOnly === undefined ? (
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
    </div>
  );
}

/** A list of exceptions. With `withService`, for the whole server. */
export function ExceptionsTable({
  exceptions,
  language,
  withService = false,
  action,
}: {
  exceptions: readonly WatchException[];
  language: string;
  withService?: boolean;
  action?: (exception: WatchException) => ReactNode;
}) {
  const { t } = useTranslation("security");
  const stateOf = (exception: WatchException) =>
    exception.active ? "active" : exception.endedAt === null ? "over" : "ended";
  return (
    <div className="overflow-x-auto">
      <Table aria-label={t("service.exceptionsTitle")} className="min-w-[760px]">
        <THead>
          <TR>
            {withService && <TH>{t("columns.service")}</TH>}
            <TH>{t("columns.advisory")}</TH>
            <TH>{t("columns.package")}</TH>
            <TH>{t("columns.kind")}</TH>
            <TH>{t("columns.until")}</TH>
            <TH>{t("columns.state")}</TH>
            <TH>{t("columns.by")}</TH>
            <TH>{t("columns.reason")}</TH>
            {action !== undefined && (
              <TH className="text-right">
                <span className="sr-only">{t("columns.actions")}</span>
              </TH>
            )}
          </TR>
        </THead>
        <TBody>
          {exceptions.map((exception) => (
            <TR key={exception.id} className={exception.active ? undefined : "text-muted"}>
              {withService && (
                <TD mono>
                  {exception.projectName}/{exception.serviceName}
                </TD>
              )}
              <TD mono>{exception.advisory}</TD>
              <TD>
                <span className="font-mono text-xs [overflow-wrap:anywhere]">
                  {exception.packageName} {exception.installedVersion}
                </span>
              </TD>
              <TD>{t(`kinds.${exception.kind}`)}</TD>
              <TD>{formatDay(exception.endsAt, language)}</TD>
              <TD>
                <Badge tone={exception.active ? "accent" : "off"}>{t(`states.${stateOf(exception)}`)}</Badge>
              </TD>
              <TD>{exception.author ?? "--"}</TD>
              <TD>
                <p className="max-w-[40ch] text-sm [overflow-wrap:anywhere]">{exception.reason}</p>
              </TD>
              {action !== undefined && <TD className="text-right">{action(exception)}</TD>}
            </TR>
          ))}
        </TBody>
      </Table>
    </div>
  );
}

/**
 * The watch in a service's Vulnerabilities tab: where the project's survey stands, what changed since
 * the time before, and the exceptions. `findingAction` goes at the end of each row of the newest scan.
 */
export function useServiceWatch(project: string, service: string) {
  const { t } = useTranslation("security");
  const queryClient = useQueryClient();
  const [risk, setRisk] = useState<RiskTarget | null>(null);
  const exceptions = useQuery(serviceExceptionsQuery(project, service));
  const watch = useQuery(projectWatchQuery(project));
  // An operator acts on the watch; a viewer reads it.
  const role = useProjectRole(project);
  const readOnly = role === "viewer" ? t("service.viewer") : undefined;

  const refresh = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: serviceWatchKey(project, service) });
    await queryClient.invalidateQueries({ queryKey: projectWatchKey(project) });
  }, [queryClient, project, service]);

  // A survey that ends has scanned this service again: what it found is read again.
  const status = watch.data?.lastSurvey?.status;
  const previous = useRef(status);
  useEffect(() => {
    if (previous.current === "running" && status !== "running") {
      void queryClient.invalidateQueries({ queryKey: ["services", project, service] });
    }
    previous.current = status;
  }, [status, queryClient, project, service]);

  const findingAction = (finding: VulnerabilityFinding): ReactNode => {
    const exception = exceptions.data?.items.find((item) => sameTarget(item, finding));
    if (exception !== undefined) {
      return <ExceptedMark exception={exception} />;
    }
    if (readOnly !== undefined) {
      return null;
    }
    return (
      <Button
        size="sm"
        variant="ghost"
        onClick={() =>
          setRisk({
            advisory: finding.id,
            packageName: finding.packageName,
            installedVersion: finding.installedVersion,
          })
        }
      >
        {t("accept.action")}
      </Button>
    );
  };

  const panel = (
    <section className="grid gap-4">
      <SectionIntro pictogram="activity" title={t("service.title")} description={t("service.description")} />
      <SurveyLine project={project} readOnly={readOnly} />
      <NewSinceLastSurvey
        project={project}
        service={service}
        onAccept={readOnly === undefined ? setRisk : undefined}
      />
      <ServiceExceptions project={project} service={service} readOnly={readOnly} />
    </section>
  );

  const dialog = (
    <AcceptRiskDialog project={project} service={service} target={risk} onClose={() => setRisk(null)} />
  );

  return { panel, dialog, findingAction, refresh };
}
