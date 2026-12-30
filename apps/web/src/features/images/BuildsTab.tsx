import type { ImageBuild } from "@opsifier/contract";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import { Button, EmptyState, ErrorState, Lamp, Skeleton } from "../../ui";
import { useProjectRole } from "../auth/identity";
import { imageBuildsQuery, isOpen } from "./api";
import { useBuildCalls } from "./calls";
import { useImageParams } from "./params";
import { BuildFacts, BuildNames, BuiltFrom, useNow, useProblemWords } from "./parts";
import { buildStates } from "./states";

function BuildRow({ build, now, operator }: { build: ImageBuild; now: number; operator: boolean }) {
  const { t } = useTranslation("images");
  const said = useProblemWords();
  const { cancel, again } = useBuildCalls();
  const { projectName, imageName, number, status, problem } = build;
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 border-b py-3 last:border-b-0">
      <span className="mt-0.5 inline-flex">
        <Lamp state={buildStates[status]} label={t(`status.${status}`)} still={status === "waiting"} />
      </span>
      <div className="grid grid-cols-1 min-w-0 gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
          <Link
            to="/images/$project/$image/builds/$number"
            params={{ project: projectName, image: imageName, number: String(number) }}
            aria-label={t("build.title", { number })}
            className="font-mono text-sm font-medium underline-offset-2 hover:underline"
          >
            {`#${number}`}
          </Link>
          <BuiltFrom build={build} commit />
        </div>
        <BuildNames build={build} />
        <BuildFacts build={build} now={now} />
        {problem !== null && (
          <p className={status === "failed" ? "text-xs text-bad wrap-anywhere" : "text-xs text-muted"}>
            {said(problem)}
          </p>
        )}
      </div>
      {operator &&
        (isOpen(build) ? (
          <Button
            size="sm"
            onClick={() => cancel(build)}
            aria-label={t("cancel.named", { image: imageName, number })}
          >
            {t("cancel.label")}
          </Button>
        ) : (
          status !== "succeeded" && (
            <Button size="sm" onClick={() => again(build)} aria-label={t("again.named", { number })}>
              {t("again.label")}
            </Button>
          )
        ))}
    </li>
  );
}

/** Every build of the image the panel remembers, the newest first. */
export function BuildsTab() {
  const { t } = useTranslation(["images", "common"]);
  const { project, image } = useImageParams();
  const builds = useInfiniteQuery(imageBuildsQuery(project, image));
  const role = useProjectRole(project);
  const items = builds.data?.pages.flatMap((page) => page.items) ?? [];
  const now = useNow(items.some(({ status }) => status === "running"));

  if (builds.data === undefined) {
    return builds.isError ? (
      <ErrorState message={errorMessage(builds.error, t)} onRetry={() => builds.refetch()} />
    ) : (
      <div className="grid grid-cols-1 gap-3">
        <Skeleton className="h-12" />
        <Skeleton className="h-12" />
      </div>
    );
  }
  if (items.length === 0) {
    return (
      <EmptyState
        illustration="no-deployments"
        title={t("builds.empty")}
        description={t("builds.emptyHint")}
      />
    );
  }
  return (
    <div className="grid grid-cols-1 max-w-[1100px] gap-3">
      <ul className="border-t" aria-label={t("sheet.builds")}>
        {items.map((build) => (
          <BuildRow
            key={build.number}
            build={build}
            now={now}
            operator={role !== null && role !== "viewer"}
          />
        ))}
      </ul>
      {builds.hasNextPage && (
        <div>
          <Button pending={builds.isFetchingNextPage} onClick={() => builds.fetchNextPage()}>
            {t("builds.more")}
          </Button>
        </div>
      )}
    </div>
  );
}
