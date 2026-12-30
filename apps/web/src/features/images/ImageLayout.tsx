import type { ImageEntry } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link, Outlet } from "@tanstack/react-router";
import { Hammer } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatRelativeTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import { Button, ErrorState, Lamp, PageHeader, Skeleton, toast } from "../../ui";
import { useProjectRole } from "../auth/identity";
import { useServerName } from "../nodes/servers";
import { imageQuery, imagesApi, imagesQuery, useLiveImages } from "./api";
import { useBuildCalls } from "./calls";
import { useImageParams } from "./params";
import { ProblemBanner } from "./parts";
import { StartBuildDialog } from "./StartBuildDialog";
import { stateOfImage } from "./states";
import { Troubles } from "./Troubles";

const tabClass =
  "relative flex h-9 shrink-0 items-center whitespace-nowrap text-sm text-muted after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:origin-left after:scale-x-0 after:bg-highlight after:transition-transform after:duration-[160ms] after:ease-out hover:text-ink data-[status=active]:font-medium data-[status=active]:text-ink data-[status=active]:after:scale-x-100";

/** Reads the repository without waiting for the next regular look. */
function LookButton({ image }: { image: ImageEntry }) {
  const { t } = useTranslation(["images", "common"]);
  const { refresh } = useBuildCalls();
  const look = async () => {
    try {
      const { builds, tooMany, moved } = await imagesApi.look(image.projectName, image.name);
      if (tooMany !== null) {
        toast.error(t("look.tooMany", { count: tooMany }), t("look.tooManyHint"));
      } else if (moved.length > 0) {
        toast.error(t("look.moved", { names: moved.join(", ") }), t("look.movedHint"));
      } else {
        toast.success(builds === 0 ? t("look.nothing") : t("look.builds", { count: builds }));
      }
    } catch (failure) {
      toast.error(t("look.failed"), errorMessage(failure, t));
    }
    await refresh();
  };
  return (
    <Button onClick={look} tooltip={t("look.hint")}>
      {t("look.label")}
    </Button>
  );
}

function ImageHeader({
  image,
  operator,
  unread,
}: {
  image: ImageEntry;
  operator: boolean;
  /** The last look at its repository failed, whatever the cause. */
  unread: boolean;
}) {
  const { t, i18n } = useTranslation(["images", "shell"]);
  const [starting, setStarting] = useState(false);
  const serverName = useServerName();
  const { state, words } = stateOfImage(image);
  const { projectName, name, repository, repositories, watchedAt, followed, server, lostServer } = image;
  const params = { project: projectName, image: name };
  const reading = !followed
    ? t("sheet.notFollowed")
    : unread
      ? words !== "unread" && t("state.unread")
      : watchedAt === null
        ? t("sheet.notLooked")
        : t("sheet.looked", { when: formatRelativeTime(watchedAt, i18n.language) });
  return (
    <PageHeader
      leading={<Lamp state={state} size="lg" label={t(`state.${words}`)} />}
      title={name}
      description={
        <div className="grid grid-cols-1 gap-0.5 text-sm">
          <p className="font-mono text-xs wrap-anywhere">
            {repository !== null && `${repository} → `}
            {repositories.join(", ")}
          </p>
          <p className="text-xs">
            <Link
              to="/projects/$project"
              params={{ project: projectName }}
              className="underline underline-offset-2 hover:text-ink"
            >
              {t("sheet.project", { project: projectName })}
            </Link>
            {" · "}
            {[
              t(`state.${words}`),
              lostServer !== null
                ? t("sheet.wasBuiltOn", { server: lostServer })
                : server === null
                  ? t("sheet.noServer")
                  : t("sheet.builtOn", { server: serverName(server) }),
              t(`platform.${image.platform === "linux/amd64" ? "amd64" : "arm64"}`),
              reading,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
      }
      actions={
        operator ? (
          <>
            {followed && <LookButton image={image} />}
            <Button
              variant="primary"
              icon={<Hammer aria-hidden="true" className="size-4" />}
              onClick={() => setStarting(true)}
            >
              {t("start.label")}
            </Button>
          </>
        ) : undefined
      }
    >
      <nav aria-label={t("sheet.tabs")} className="flex gap-5 overflow-x-auto">
        <Link
          to="/images/$project/$image"
          params={params}
          activeOptions={{ exact: true, includeSearch: false }}
          className={tabClass}
        >
          {t("sheet.builds")}
        </Link>
        <Link to="/images/$project/$image/names" params={params} className={tabClass}>
          {t("sheet.names")}
        </Link>
        {operator && (
          <Link to="/images/$project/$image/settings" params={params} className={tabClass}>
            {t("sheet.settings")}
          </Link>
        )}
      </nav>
      {starting && <StartBuildDialog project={projectName} image={name} onClose={() => setStarting(false)} />}
    </PageHeader>
  );
}

/** One image: how it is doing, then its builds, its names or its settings. */
export function ImageLayout() {
  const { t } = useTranslation(["images", "common"]);
  const { project, image: name } = useImageParams();
  const { data, isError, error, refetch } = useQuery(imageQuery(project, name));
  const held = (data?.troubles.length ?? 0) > 0;
  const { data: all } = useQuery({ ...imagesQuery, enabled: held });
  const role = useProjectRole(project);
  useLiveImages();

  if (data === undefined) {
    return (
      <div className="px-4 py-6 md:px-6 lg:px-8">
        {isError ? (
          <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
        ) : (
          <div className="grid grid-cols-1 gap-3">
            <Skeleton className="h-16" />
            <Skeleton className="h-12" />
          </div>
        )}
      </div>
    );
  }
  const troubles = held ? (all?.troubles ?? []).filter(({ id }) => data.troubles.includes(id)) : [];
  return (
    <>
      <ImageHeader
        image={data}
        operator={role !== null && role !== "viewer"}
        unread={data.repositoryProblem !== null || troubles.some(({ kind }) => kind === "host")}
      />
      <div className="grid grid-cols-[minmax(0,1fr)] gap-6 px-4 py-6 md:px-6 lg:px-8">
        <Troubles troubles={troubles} />
        {data.lostServer !== null && (
          <ProblemBanner
            problem={{
              code: "server_gone",
              message: t("sheet.wasBuiltOn", { server: data.lostServer }),
              params: { server: data.lostServer },
            }}
          >
            <p>{t("sheet.waitsForServer")}</p>
          </ProblemBanner>
        )}
        {!held && data.repositoryProblem !== null && (
          <ProblemBanner problem={data.repositoryProblem}>
            <p>{t("sheet.unread")}</p>
          </ProblemBanner>
        )}
        <Outlet />
      </div>
    </>
  );
}
