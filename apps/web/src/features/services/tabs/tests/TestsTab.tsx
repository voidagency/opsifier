import type { ActionEntry, ServiceTests, StartTestRunRequest } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MonitorCheck } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isApiError } from "../../../../lib/api";
import { formatDateTime } from "../../../../lib/format";
import { errorMessage } from "../../../../lib/forms";
import { Button, EmptyState, ErrorState, MonoValue, SectionIntro, Skeleton, toast } from "../../../../ui";
import { useProjectRole } from "../../../auth/identity";
import { useServiceParams } from "../../api";
import { LiveActionPanel, useActionLog, useLiveAction } from "../../LiveAction";
import {
  PAGES_ACTION_TYPE,
  READY_ACTION_TYPE,
  SUITE_ACTION_TYPE,
  testRunQuery,
  testsApi,
  testsKey,
  testsQuery,
} from "./api";
import { History } from "./History";
import { LoadSection } from "./LoadSection";
import { ReadyCheckButton } from "./ReadyCheckDialog";
import { RunSuiteButton } from "./RunSuiteDialog";
import { RunView } from "./RunView";
import { TestSettings } from "./TestSettings";

const TYPES = [PAGES_ACTION_TYPE, READY_ACTION_TYPE, SUITE_ACTION_TYPE];

const RUNNING: Record<string, "pages" | "ready" | "suite"> = {
  [PAGES_ACTION_TYPE]: "pages",
  [READY_ACTION_TYPE]: "ready",
  [SUITE_ACTION_TYPE]: "suite",
};

const pageClass = "grid max-w-[1100px] grid-cols-1 gap-8 px-4 py-6 md:px-6 lg:px-8";

/** An App has no workspace: its project's own tests are sent from where they are. */
function SendSuite({ project, service, refused }: { project: string; service: string; refused: boolean }) {
  const { t } = useTranslation("service-tests");
  return (
    <section className="grid gap-x-10 gap-y-4 lg:grid-cols-[minmax(0,260px)_minmax(0,520px)]">
      <SectionIntro pictogram="console" title={t("send.title")} description={t("send.description")} />
      <div className="grid min-w-0 grid-cols-1 gap-2">
        <p className="text-sm text-muted">{t(refused ? "send.refused" : "send.command")}</p>
        {!refused && (
          <MonoValue
            value={`opsifier tests run ${project}/${service} --from ./tests`}
            copy
            copyLabel={t("send.copy")}
            className="rounded-sm border bg-wash px-3 py-2 text-xs [overflow-wrap:anywhere]"
          />
        )}
      </div>
    </section>
  );
}

/**
 * The tests of a service: its pages opened in a real browser, on a computer's screen and on a phone's,
 * the checks that are ready to use, and the project's own Playwright suite when it has one.
 */
export function TestsTab() {
  const { t, i18n } = useTranslation(["service-tests", "common"]);
  const { project, service } = useServiceParams();
  const role = useProjectRole(project);
  const queryClient = useQueryClient();
  const query = testsQuery(project, service);
  const { data, isPending, isError, error, refetch } = useQuery(query);
  const refresh = useCallback(
    // The kept runs never change: only the list is read again.
    () => queryClient.invalidateQueries({ queryKey: testsKey(project, service), exact: true }),
    [queryClient, project, service],
  );
  const { live, run } = useLiveAction({ project, service, types: TYPES, onEnd: refresh });
  const { openLog, logDialog } = useActionLog();
  const [chosen, setChosen] = useState<string | null>(null);
  const past = useQuery({ ...testRunQuery(project, service, chosen ?? ""), enabled: chosen !== null });
  const place = useRef<HTMLElement>(null);

  /** The history is under the results: the page goes back up to the run that was picked there. */
  const show = (id: string | null) => {
    setChosen(id);
    place.current?.focus({ preventScroll: true });
    place.current?.scrollIntoView({ block: "start" });
  };

  /** A test that fails is an answer, said as one. Only a run that left nothing went wrong itself. */
  const announce = ({ id, status, error: reason }: ActionEntry) => {
    if (status === "cancelled") {
      return;
    }
    const kept = queryClient.getQueryData<ServiceTests>(query.queryKey)?.runs.find((one) => one.id === id);
    if (kept === undefined) {
      toast.error(t("ended.error"), reason ?? undefined);
      return;
    }
    const what = kept.check === null ? kept.kind : "ready";
    if (kept.status === "passed") {
      toast.success(t(`ended.${what}Passed`));
    } else {
      // None of them failed: something else stopped them.
      toast.error(t(kept.counts.failed === 0 ? "ended.stopped" : `ended.${what}Failed`));
    }
  };

  /** Follows a run to its end. Rejects only when the panel won't start it. */
  const start = (request: StartTestRunRequest) =>
    new Promise<void>((accepted, refused) => {
      run(async () => {
        const action = await testsApi.run(project, service, request);
        setChosen(null);
        accepted();
        return action;
      }).then(announce, refused);
    });

  const checkPages = () =>
    start({ kind: "pages" }).catch((failure: unknown) => {
      toast.error(t("ended.error"), errorMessage(failure, t));
    });

  if (isPending) {
    return (
      <div className="grid max-w-[1100px] gap-3 px-4 py-6 md:px-6 lg:px-8">
        <Skeleton className="h-6 w-1/3" />
        <Skeleton className="h-16" />
        <Skeleton className="h-44" />
      </div>
    );
  }

  const intro = <SectionIntro pictogram="test" title={t("title")} description={t("description")} />;

  if (isError) {
    const outOfReach = isApiError(error) && error.status === 403;
    return (
      <div className={pageClass}>
        {outOfReach ? (
          <>
            {intro}
            <EmptyState illustration="not-found" title={t("viewer.title")} description={t("viewer.reason")} />
          </>
        ) : (
          <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
        )}
      </div>
    );
  }

  const { pagesUnavailable, suiteUnavailable, latest } = data;
  const readOnly = role === "viewer" ? t("viewer.reason") : undefined;
  const underWay = live === null ? undefined : t("busy");
  const pagesReason =
    readOnly ?? (pagesUnavailable === null ? underWay : t(`unavailable.${pagesUnavailable}.reason`));
  const suiteReason =
    readOnly ?? (suiteUnavailable === null ? underWay : t(`unavailable.${suiteUnavailable}.reason`));

  const first = latest === null;
  const buttons = (
    <div className="flex flex-wrap gap-2">
      <Button
        variant={first ? "primary" : "secondary"}
        icon={<MonitorCheck aria-hidden="true" className="size-4" />}
        disabledReason={pagesReason}
        onClick={checkPages}
      >
        {t("checkPages")}
      </Button>
      <ReadyCheckButton tests={data} disabledReason={pagesReason} onRun={start} />
      {data.hasWorkspace && (
        <RunSuiteButton
          project={project}
          service={service}
          tests={data}
          variant="secondary"
          disabledReason={suiteReason}
          onRun={start}
        />
      )}
    </div>
  );

  const latestId = latest?.id ?? null;
  const shownRun = data.runs.find(({ id }) => id === (chosen ?? latestId));
  const shown = () => {
    if (chosen === null) {
      return latest === null ? null : <RunView key={latest.id} run={latest} onLog={openLog} />;
    }
    const back = (
      <Button size="sm" variant="ghost" onClick={() => show(null)}>
        {t("past.back")}
      </Button>
    );
    if (past.isPending) {
      return <Skeleton className="h-44" />;
    }
    if (past.isError) {
      return (
        <div className="grid justify-items-start gap-3">
          <ErrorState message={errorMessage(past.error, t)} onRetry={() => past.refetch()} />
          {back}
        </div>
      );
    }
    return (
      <div className="grid grid-cols-1 gap-4">
        <div className="flex flex-wrap items-center gap-3 rounded-sm border px-3 py-2 text-sm">
          <span>{t("past.notice", { when: formatDateTime(past.data.startedAt, i18n.language) })}</span>
          {back}
        </div>
        <RunView key={past.data.id} run={past.data} onLog={openLog} />
      </div>
    );
  };

  const empty =
    pagesUnavailable === null || (data.hasWorkspace && suiteUnavailable === null)
      ? { art: "no-activity" as const, words: "empty" as const }
      : { art: "no-deployments" as const, words: `unavailable.${pagesUnavailable}` as const };
  // The pages the last check of pages linked to, whichever run is on show.
  const links = latest?.links ?? [];

  return (
    <div className={pageClass}>
      <div className="flex flex-wrap items-start justify-between gap-4">
        {intro}
        {(!first || live !== null) && buttons}
      </div>

      {live !== null && (
        <LiveActionPanel
          live={live}
          title={t(`running.${RUNNING[live.type] ?? "pages"}`)}
          stopLabel={t("running.stop")}
        />
      )}

      {first && live === null ? (
        <EmptyState
          illustration={empty.art}
          title={t(`${empty.words}.title`)}
          description={t(`${empty.words}.description`)}
          action={buttons}
        />
      ) : (
        <section
          ref={place}
          tabIndex={-1}
          aria-label={
            shownRun === undefined
              ? t("title")
              : t("run.of", { when: formatDateTime(shownRun.startedAt, i18n.language) })
          }
          className="scroll-mt-24 outline-none empty:hidden"
        >
          {shown()}
        </section>
      )}

      {data.runs.length > 0 && (
        <History
          runs={data.runs}
          shownId={chosen ?? latestId}
          onShow={(picked) => show(picked.id === latestId ? null : picked.id)}
          onLog={openLog}
        />
      )}

      <TestSettings
        key={`${project}/${service}`}
        project={project}
        service={service}
        tests={data}
        links={links}
        disabledReason={readOnly}
      />

      <LoadSection
        key={`load ${project}/${service}`}
        project={project}
        service={service}
        disabledReason={readOnly}
        onLog={openLog}
      />

      {!data.hasWorkspace && suiteUnavailable !== "not_supported" && (
        <SendSuite project={project} service={service} refused={suiteUnavailable === "administrators_only"} />
      )}

      {logDialog}
    </div>
  );
}
