import type { BoxRepositoryAccess } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { isApiError } from "../../../../lib/api";
import { errorMessage } from "../../../../lib/forms";
import { EmptyState, ErrorState, FormBanner, SectionIntro, Skeleton } from "../../../../ui";
import { useProjectRole } from "../../../auth/identity";
import { useServiceParams } from "../../api";
import { LiveActionPanel, useActionLog, useLiveAction } from "../../LiveAction";
import { UPDATE_ACTION_TYPE } from "../box-dependencies/api";
import {
  boxRepositoryKey,
  boxRepositoryQuery,
  boxRepositoryStatusQuery,
  CLONE_ACTION_TYPE,
  COMMIT_ACTION_TYPE,
  PULL_ACTION_TYPE,
  PUSH_ACTION_TYPE,
  SWITCH_ACTION_TYPE,
} from "./api";
import { ChangesPanel } from "./ChangesPanel";
import { ClonePanel } from "./ClonePanel";
import { CommitsPanel } from "./CommitsPanel";
import { CopyHeader } from "./CopyHeader";
import { LinkSection } from "./LinkSection";
import type { Operations } from "./operations";

/** What changes the files or the branches. An update of packages is one: it rewrites the lock file. */
const TYPES = [
  CLONE_ACTION_TYPE,
  PULL_ACTION_TYPE,
  SWITCH_ACTION_TYPE,
  COMMIT_ACTION_TYPE,
  PUSH_ACTION_TYPE,
  UPDATE_ACTION_TYPE,
];

/** Asking again wouldn't change these: they say who is asking, or where the box is at. */
const SETTLED = new Set(["forbidden", "service_reaches_server"]);

function Loading() {
  return (
    <div className="grid max-w-[1100px] gap-3 px-4 py-6 md:px-6 lg:px-8">
      <Skeleton className="h-6 w-1/3" />
      <Skeleton className="h-16" />
      <Skeleton className="h-6" />
      <Skeleton className="h-6" />
    </div>
  );
}

/**
 * The repository in a box's workspace: what changed since the last commit, the commits made here, and
 * pulling and pushing. Git runs in the box; the panel alone holds what opens the repository.
 */
export function BoxRepositoryTab() {
  const { t } = useTranslation(["service-box-repository", "common"]);
  const { project, service } = useServiceParams();
  const role = useProjectRole(project);
  const queryClient = useQueryClient();
  const settings = useQuery(boxRepositoryQuery(project, service));
  const ready = settings.data !== undefined && settings.data.unavailable === null;
  const status = useQuery({ ...boxRepositoryStatusQuery(project, service), enabled: ready });
  const refresh = useCallback(
    () => queryClient.invalidateQueries({ queryKey: boxRepositoryKey(project, service) }),
    [queryClient, project, service],
  );
  const { live, run } = useLiveAction({ project, service, types: TYPES, onEnd: refresh });
  const { openLog, logDialog } = useActionLog();
  const [access, setAccess] = useState<BoxRepositoryAccess | null>(null);
  const operations = useMemo<Operations>(
    () => ({ project, service, run, openLog }),
    [project, service, run, openLog],
  );

  if (settings.isPending) {
    return <Loading />;
  }
  if (settings.isError) {
    const refused = isApiError(settings.error) && SETTLED.has(settings.error.code);
    return (
      <div className="px-4 py-6 md:px-6 lg:px-8">
        {refused ? (
          <EmptyState
            illustration="not-found"
            title={t("refused.title")}
            description={t("refused.description")}
          />
        ) : (
          <ErrorState message={errorMessage(settings.error, t)} onRetry={() => settings.refetch()} />
        )}
      </div>
    );
  }

  const { link, unavailable, simulated } = settings.data;
  const copy = unavailable === null ? (status.data?.workingCopy ?? null) : null;
  const folder = status.data?.folder ?? ".";
  const problem = status.data?.problem ?? null;
  const busyReason = live === null ? undefined : t("busy");
  const lockedReason =
    role === null || role === "admin" || role === "maintainer" ? undefined : t("reasons.maintainer");

  /** What stands where the files and the commits would be, when they can't be read. */
  const inTheBox = () => {
    if (unavailable !== null) {
      return (
        <FormBanner tone="info" title={t(`unavailable.${unavailable}.title`)}>
          {t(`unavailable.${unavailable}.description`)}
        </FormBanner>
      );
    }
    if (status.isPending) {
      return (
        <div className="grid gap-3">
          <Skeleton className="h-8 w-1/3" />
          <Skeleton className="h-16" />
        </div>
      );
    }
    if (status.isError) {
      const settled = isApiError(status.error) && SETTLED.has(status.error.code);
      return (
        <ErrorState
          message={errorMessage(status.error, t)}
          onRetry={settled ? undefined : () => status.refetch()}
        />
      );
    }
    if (problem?.code === "failed") {
      return (
        <FormBanner title={t("unreadable")}>
          <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{problem.detail}</span>
        </FormBanner>
      );
    }
    return null;
  };

  return (
    <div className="grid max-w-[1100px] gap-8 px-4 py-6 md:px-6 lg:px-8">
      <SectionIntro pictogram="git" title={t("title")} description={t("description")} />
      {simulated && <FormBanner tone="info">{t("simulated")}</FormBanner>}

      {copy === null ? (
        inTheBox()
      ) : (
        <>
          <CopyHeader
            copy={copy}
            folder={folder}
            link={link}
            operations={operations}
            busyReason={busyReason}
            running={live}
            onRefresh={refresh}
          />
          <ChangesPanel
            key={folder}
            copy={copy}
            folder={folder}
            operations={operations}
            busyReason={busyReason}
          />
          {link !== null && copy.matchesLink !== false && (
            <CommitsPanel
              // Another branch is another place to push to.
              key={`commits|${copy.branch ?? ""}`}
              copy={copy}
              link={link}
              operations={operations}
              busyReason={busyReason}
            />
          )}
        </>
      )}

      {/* Always in the same place of the tree: what is being typed in it outlives an answer of the box. */}
      <LinkSection
        project={project}
        service={service}
        link={link}
        lockedReason={lockedReason}
        access={access}
        onAccess={setAccess}
      />

      {copy === null && live?.type === CLONE_ACTION_TYPE && (
        <LiveActionPanel live={live} title={t("running.clone")} />
      )}
      {copy === null && problem?.code === "no_repository" && link !== null && (
        <ClonePanel link={link} access={access} operations={operations} busyReason={busyReason} />
      )}
      {logDialog}
    </div>
  );
}
