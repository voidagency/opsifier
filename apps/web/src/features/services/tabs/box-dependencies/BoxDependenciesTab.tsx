import type { ActionEntry, UpdateBoxDependenciesRequest } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { PackageSearch } from "lucide-react";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime, formatRelativeTime } from "../../../../lib/format";
import { errorMessage } from "../../../../lib/forms";
import { Button, EmptyState, ErrorState, FormBanner, SectionIntro, Skeleton, toast } from "../../../../ui";
import { useProjectRole } from "../../../auth/identity";
import { useServiceParams } from "../../api";
import { LiveActionPanel, useActionLog, useLiveAction } from "../../LiveAction";
import {
  boxDependenciesApi,
  boxDependenciesKey,
  boxDependenciesQuery,
  CHECK_ACTION_TYPE,
  UPDATE_ACTION_TYPE,
} from "./api";
import { LastUpdate } from "./LastUpdate";
import { ProjectPanel } from "./ProjectPanel";

const TYPES = [CHECK_ACTION_TYPE, UPDATE_ACTION_TYPE];

/**
 * The packages of the projects in a box's workspace, as their own package managers report them, and
 * their updates: each package on its own, so that one that can't move doesn't hold the others back.
 */
export function BoxDependenciesTab() {
  const { t, i18n } = useTranslation(["service-box-dependencies", "common"]);
  const { project, service } = useServiceParams();
  const role = useProjectRole(project);
  const queryClient = useQueryClient();
  const { data, isPending, isError, error, refetch } = useQuery(boxDependenciesQuery(project, service));
  const refresh = useCallback(
    () => queryClient.invalidateQueries({ queryKey: boxDependenciesKey(project, service) }),
    [queryClient, project, service],
  );
  const { live, run } = useLiveAction({ project, service, types: TYPES, onEnd: refresh });
  const { openLog, logDialog } = useActionLog();

  const ask = async (
    request: () => Promise<ActionEntry>,
    said: { done: string; failed: string },
  ): Promise<void> => {
    try {
      const { status, error: reason } = await run(request);
      if (status === "succeeded") {
        toast.success(said.done);
      } else if (status !== "cancelled") {
        toast.error(said.failed, reason ?? undefined);
      }
    } catch (failure) {
      toast.error(said.failed, errorMessage(failure, t));
    }
  };

  const check = () =>
    ask(() => boxDependenciesApi.check(project, service), {
      done: t("checked"),
      failed: t("checkFailed"),
    });

  const update = (request: UpdateBoxDependenciesRequest) =>
    ask(() => boxDependenciesApi.update(project, service, request), {
      done: t("updateDone"),
      failed: t("updateFailed"),
    });

  if (isPending) {
    return (
      <div className="grid max-w-[1100px] gap-3 px-4 py-6 md:px-6 lg:px-8">
        <Skeleton className="h-6 w-1/3" />
        <Skeleton className="h-16" />
        <Skeleton className="h-6" />
        <Skeleton className="h-6" />
      </div>
    );
  }

  if (isError) {
    return (
      <div className="px-4 py-6 md:px-6 lg:px-8">
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      </div>
    );
  }

  const { unavailable, report, lastUpdate } = data;
  const intro = <SectionIntro pictogram="dependency" title={t("title")} description={t("description")} />;

  if (unavailable !== null && report === null) {
    return (
      <div className="grid max-w-[1100px] gap-6 px-4 py-6 md:px-6 lg:px-8">
        {intro}
        <EmptyState
          illustration={unavailable === "not_deployed" ? "no-deployments" : "not-found"}
          title={t(`unavailable.${unavailable}.title`)}
          description={t(`unavailable.${unavailable}.description`)}
        />
      </div>
    );
  }

  const whyNot = () => {
    if (role === "viewer") {
      return t("viewer");
    }
    if (unavailable !== null) {
      return t(`unavailable.${unavailable}.reason`);
    }
    return live === null ? undefined : t("busy");
  };
  const disabledReason = whyNot();
  const checkButton = (
    <Button
      variant={report === null ? "primary" : "secondary"}
      icon={<PackageSearch aria-hidden="true" className="size-4" />}
      disabledReason={disabledReason}
      onClick={check}
    >
      {report === null ? t("check") : t("checkAgain")}
    </Button>
  );

  const outdated = report !== null && lastUpdate !== null && report.checkedAt < lastUpdate.finishedAt;
  const results = lastUpdate !== null && (
    <LastUpdate
      update={lastUpdate}
      project={report?.projects.find(
        ({ folder, manager }) => folder === lastUpdate.folder && manager === lastUpdate.manager,
      )}
      disabledReason={disabledReason}
      onUpdate={update}
      onLog={() => openLog(lastUpdate.actionId)}
    />
  );
  // An update ends with a check of its own. As long as that is the last one, its results come first.
  const justUpdated = outdated || lastUpdate?.actionId === report?.actionId;

  return (
    <div className="grid max-w-[1100px] gap-8 px-4 py-6 md:px-6 lg:px-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="grid gap-1">
          {intro}
          {report !== null && (
            <p className="text-sm text-muted">
              <span title={formatDateTime(report.checkedAt, i18n.language)}>
                {t("checkedAt", { when: formatRelativeTime(report.checkedAt, i18n.language) })}
              </span>
              {" · "}
              <button
                type="button"
                onClick={() => openLog(report.actionId)}
                className="underline underline-offset-2 hover:text-ink"
              >
                {t("log")}
              </button>
            </p>
          )}
        </div>
        {(report !== null || live !== null) && checkButton}
      </div>

      {(report?.simulated === true || outdated || (report?.projectsOmitted ?? 0) > 0) && (
        <div className="grid gap-2">
          {report?.simulated === true && <FormBanner tone="info">{t("notices.simulated")}</FormBanner>}
          {outdated && <FormBanner tone="warning">{t("notices.outdated")}</FormBanner>}
          {report !== null && report.projectsOmitted > 0 && (
            <FormBanner tone="info">
              {t("notices.projectsOmitted", {
                count: report.projectsOmitted,
                kept: report.projects.length,
              })}
            </FormBanner>
          )}
        </div>
      )}

      {live !== null && (
        <LiveActionPanel
          live={live}
          title={t(live.type === UPDATE_ACTION_TYPE ? "running.update" : "running.check")}
        />
      )}

      {justUpdated && results}

      {report === null && live === null && (
        <EmptyState
          illustration="no-activity"
          title={t("empty.title")}
          description={t("empty.description")}
          action={checkButton}
        />
      )}

      {report !== null && report.projects.length === 0 && (
        <EmptyState
          illustration="not-found"
          title={t("noProject.title")}
          description={t("noProject.description")}
        />
      )}

      {report?.projects.map((found) => (
        <ProjectPanel
          // What was ticked was ticked on this report. Another one starts from nothing.
          key={`${report.actionId}|${found.manager}|${found.folder}`}
          project={found}
          disabledReason={disabledReason}
          onUpdate={update}
        />
      ))}

      {!justUpdated && results}

      {logDialog}
    </div>
  );
}
