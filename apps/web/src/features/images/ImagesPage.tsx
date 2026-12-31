import type { ImageEntry, ImageList } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import {
  buttonClass,
  countStates,
  EmptyState,
  ErrorState,
  FormBanner,
  HealthSummary,
  Input,
  Lamp,
  PageHeader,
  Skeleton,
  type VisualState,
} from "../../ui";
import { imagesQuery, useLiveImages } from "./api";
import { BuildFacts, BuildNames, BuiltFrom, useNow, useProblemWords } from "./parts";
import { Queue } from "./Queue";
import { stateOfImage } from "./states";
import { Troubles } from "./Troubles";

/** From how many images on it is quicker to type than to look. */
const SEARCH_FROM = 8;

/** What it is built from by itself, such as the tags that look like versions. Its settings are where that changes. */
function Rules({ image: { projectName, name, rules } }: { image: ImageEntry }) {
  const { t } = useTranslation("images");
  const taken = (["tag", "branch"] as const).flatMap((kind) => {
    const patterns = rules.filter(({ on }) => on === kind).map(({ pattern }) => pattern);
    return patterns.length === 0
      ? []
      : [t(`list.rules.${kind}`, { count: patterns.length, patterns: patterns.join(", ") })];
  });
  if (taken.length === 0) {
    return null;
  }
  const words = taken.join(" · ");
  return (
    <Link
      to="/images/$project/$image/settings"
      params={{ project: projectName, image: name }}
      title={words}
      className="line-clamp-3 min-w-0 text-xs break-words text-muted underline-offset-2 hover:underline"
    >
      {words}
    </Link>
  );
}

function ImageRow({ image, now }: { image: ImageEntry; now: number }) {
  const { t } = useTranslation("images");
  const said = useProblemWords();
  const { state, words } = stateOfImage(image);
  const { projectName, name, lastBuild, repositoryProblem, troubles } = image;
  const problem = words === "failed" ? lastBuild?.problem : words === "unread" ? repositoryProblem : null;
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1 border-b py-3 last:border-b-0 md:grid-cols-[auto_minmax(0,1fr)_minmax(0,1.3fr)]">
      <span className="mt-0.5 inline-flex">
        {/* The words are in the line below its name. */}
        <Lamp state={state} decorative />
      </span>
      <div className="grid grid-cols-1 min-w-0 gap-0.5">
        <Link
          to="/images/$project/$image"
          params={{ project: projectName, image: name }}
          className="min-w-0 truncate font-mono text-sm font-medium underline-offset-2 hover:underline"
        >
          {`${projectName}/${name}`}
        </Link>
        <p className="truncate font-mono text-xs text-muted" title={image.repositories.join(", ")}>
          {image.repositories.join(", ")}
        </p>
        <Rules image={image} />
        <p className="text-xs text-muted">
          {[
            t(`state.${words}`),
            image.waiting > 0 && t("list.waiting", { count: image.waiting }),
            troubles.length > 0 && t("list.held"),
            !image.followed && t("list.notFollowed"),
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      </div>
      <div className="col-start-2 grid min-w-0 gap-1 md:col-start-3">
        {lastBuild === null ? (
          <p className="text-xs text-muted">{t("list.neverBuilt")}</p>
        ) : (
          <>
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
              <BuiltFrom build={lastBuild} />
              <BuildNames build={lastBuild} most={4} />
            </div>
            <BuildFacts build={lastBuild} now={now} />
          </>
        )}
        {problem != null && <p className="text-xs text-bad wrap-anywhere">{said(problem)}</p>}
      </div>
    </li>
  );
}

function SetupStep({ done, children }: { done: boolean; children: ReactNode }) {
  const { t } = useTranslation("images");
  return (
    <li className="flex items-center gap-2">
      <Lamp state={done ? "running" : "stopped"} label={t(done ? "setup.done" : "setup.toDo")} />
      <span className={done ? "text-muted" : undefined}>{children}</span>
    </li>
  );
}

/** No image yet: what one needs first, for whoever can see to it. */
function NoImages({ data, create }: { data: ImageList; create: ReactNode }) {
  const { t } = useTranslation("images");
  const { ready, canCreate } = data;
  const settled = ready.server && ready.destination;
  return (
    <div className="grid grid-cols-1 gap-6">
      <EmptyState
        illustration="no-deployments"
        title={t("empty.title")}
        description={t(canCreate ? "empty.description" : "empty.member")}
        action={canCreate && settled ? create : undefined}
      />
      {canCreate && !settled && (
        <section className="grid grid-cols-1 max-w-[650px] gap-3" aria-label={t("setup.title")}>
          <h2 className="text-md font-medium">{t("setup.title")}</h2>
          <ol className="grid grid-cols-1 gap-2 text-sm">
            <SetupStep done={ready.server}>{t("setup.server")}</SetupStep>
            <SetupStep done={ready.destination}>{t("setup.destination")}</SetupStep>
          </ol>
          <div>
            <Link to="/settings/server/image-building" className={buttonClass("primary")}>
              {t("setup.open")}
            </Link>
          </div>
        </section>
      )}
    </div>
  );
}

function Images({ data, create }: { data: ImageList; create: ReactNode }) {
  const { t } = useTranslation("images");
  const [filter, setFilter] = useState<VisualState | null>(null);
  const [search, setSearch] = useState("");
  const { items, troubles, queue, ready } = data;
  const now = useNow(items.some(({ lastBuild }) => lastBuild?.status === "running"));
  const sorted = useMemo(
    () =>
      items
        .map((image) => ({
          image,
          state: stateOfImage(image).state,
          name: `${image.projectName}/${image.name}`,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [items],
  );
  if (items.length === 0) {
    return <NoImages data={data} create={create} />;
  }
  const wanted = search.trim().toLowerCase();
  const shown = sorted.filter(
    ({ image, state, name }) =>
      (filter === null || state === filter) &&
      [name, image.repository ?? "", ...image.repositories].some((text) =>
        text.toLowerCase().includes(wanted),
      ),
  );
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
      <Troubles troubles={troubles} />
      {data.canCreate && !ready.server && (
        <FormBanner tone="warning" title={t("list.noServer")}>
          <Link to="/settings/server/image-building" className="underline underline-offset-2">
            {t("troubles.toBuilding")}
          </Link>
        </FormBanner>
      )}
      <Queue builds={queue} />
      <section className="grid grid-cols-1 gap-3" aria-label={t("list.title")}>
        <HealthSummary
          counts={countStates(sorted.map(({ state }) => state))}
          selected={filter}
          onSelect={setFilter}
          stateLabels={{
            running: t("summary.built"),
            progress: t("summary.underWay"),
            stopped: t("summary.notBuilt"),
            degraded: t("summary.attention"),
          }}
        />
        {items.length >= SEARCH_FROM && (
          <Input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.currentTarget.value)}
            aria-label={t("list.search")}
            placeholder={t("list.search")}
            className="max-w-[420px]"
          />
        )}
        {shown.length === 0 ? (
          <p className="text-sm text-muted">{t("list.nothing")}</p>
        ) : (
          <ul className="border-t">
            {shown.map(({ image, name }) => (
              <ImageRow key={name} image={image} now={now} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

/** The images the panel builds from Git for its registries, and what it is building now. */
export function ImagesPage() {
  const { t } = useTranslation(["images", "common"]);
  const { data, isError, error, refetch } = useQuery(imagesQuery);
  useLiveImages();
  const create = (
    <Link to="/images/new" className={buttonClass("primary")}>
      <Plus aria-hidden="true" className="size-4" />
      {t("create.label")}
    </Link>
  );
  return (
    <>
      <PageHeader
        title={t("title")}
        description={t("description")}
        actions={data?.canCreate && data.items.length > 0 ? create : undefined}
      />
      <div className="px-4 py-6 md:px-6 lg:px-8">
        {data !== undefined ? (
          <Images data={data} create={create} />
        ) : isError ? (
          <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
        ) : (
          <div className="grid grid-cols-1 gap-3">
            <Skeleton className="h-16" />
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
          </div>
        )}
      </div>
    </>
  );
}
