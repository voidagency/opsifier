import type { ImageTag } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatRelativeTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import { Button, EmptyState, ErrorState, Input, MonoValue, Skeleton } from "../../ui";
import { useFollowedAction } from "../activity/FollowedAction";
import { useProjectRole } from "../auth/identity";
import { imageQuery, imageTagsQuery, NAMES_SHOWN } from "./api";
import { GiveNameDialog } from "./GiveNameDialog";
import { useImageParams } from "./params";
import { shortCommit } from "./parts";

const SEARCH_DELAY_MS = 200;

function NameRow({ tag, repositories }: { tag: ImageTag; repositories: readonly string[] }) {
  const { t, i18n } = useTranslation("images");
  const { project, image } = useImageParams();
  return (
    <li className="grid grid-cols-1 min-w-0 gap-1 border-b py-3 last:border-b-0">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <span className="font-mono text-sm font-medium wrap-anywhere">{tag.name}</span>
        <span className="text-xs text-muted">{t(tag.moves ? "names.moves" : "names.version")}</span>
        <span className="text-xs text-muted">
          <Link
            to="/images/$project/$image/builds/$number"
            params={{ project, image, number: String(tag.build) }}
            className="underline underline-offset-2 hover:text-ink"
          >
            {t("build.title", { number: tag.build })}
          </Link>
          {` · ${formatRelativeTime(tag.updatedAt, i18n.language)}`}
          {tag.actorEmail !== null && ` · ${tag.actorEmail}`}
        </span>
      </div>
      <ul className="grid grid-cols-1 gap-0.5">
        {repositories.map((repository) => (
          <li key={repository} className="min-w-0">
            <MonoValue
              value={`${repository}:${tag.name}`}
              truncate
              copy
              copyLabel={t("names.copy", { address: `${repository}:${tag.name}` })}
              className="text-xs text-muted"
            />
          </li>
        ))}
      </ul>
      {tag.movedTo !== null && (
        <p className="text-xs text-bad">{t("names.movedTo", { commit: shortCommit(tag.movedTo) })}</p>
      )}
    </li>
  );
}

/** The names the image has in its registries, and the build each leads to. */
export function NamesTab() {
  const { t } = useTranslation(["images", "common"]);
  const { project, image } = useImageParams();
  const [typed, setTyped] = useState("");
  const [search, setSearch] = useState("");
  const [giving, setGiving] = useState(false);
  const { data: entry } = useQuery(imageQuery(project, image));
  const { data, isError, error, refetch } = useQuery(imageTagsQuery(project, image, search));
  const role = useProjectRole(project);
  const log = useFollowedAction();
  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed.trim()), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [typed]);

  if (data === undefined) {
    return isError ? (
      <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
    ) : (
      <div className="grid grid-cols-1 gap-3">
        <Skeleton className="h-12" />
        <Skeleton className="h-12" />
      </div>
    );
  }
  const give =
    role === "admin" || role === "maintainer" ? (
      <Button onClick={() => setGiving(true)}>{t("give.label")}</Button>
    ) : null;
  return (
    <div className="grid grid-cols-1 max-w-[1100px] gap-3">
      {data.total === 0 && search === "" ? (
        <EmptyState
          illustration="no-deployments"
          title={t("names.empty")}
          description={t("names.emptyHint")}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Input
              type="search"
              value={typed}
              onChange={(event) => setTyped(event.currentTarget.value)}
              aria-label={t("names.search")}
              placeholder={t("names.search")}
              className="max-w-[420px]"
            />
            {give}
          </div>
          {data.items.length === 0 ? (
            <p className="text-sm text-muted">{t("names.nothing")}</p>
          ) : (
            <ul className="border-t" aria-label={t("names.title")}>
              {data.items.map((tag) => (
                <NameRow key={tag.name} tag={tag} repositories={entry?.repositories ?? []} />
              ))}
            </ul>
          )}
          {data.total > data.items.length && data.items.length >= NAMES_SHOWN && (
            <p className="text-xs text-muted">
              {t("names.cut", { shown: data.items.length, total: data.total })}
            </p>
          )}
        </>
      )}
      {giving && (
        <GiveNameDialog
          project={project}
          image={image}
          onClose={() => setGiving(false)}
          onStarted={log.follow}
        />
      )}
      {log.dialog}
    </div>
  );
}
