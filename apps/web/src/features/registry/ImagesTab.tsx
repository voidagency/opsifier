import {
  REGISTRY_PAGE_SIZE,
  type RegistryImage,
  type RegistryImagePage,
  type RegistryImageSort,
  registryImageSorts,
} from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn";
import { formatBytes, formatDateTime, formatRelativeTime, NO_VALUE } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  Button,
  EmptyState,
  ErrorState,
  Input,
  MonoValue,
  Select,
  Skeleton,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
} from "../../ui";
import { serviceQuery, useServiceParams } from "../services/api";
import { imagesQuery, registryQuery } from "./api";
import { SendingCommands } from "./Commands";
import { ImagePage } from "./ImagePage";
import { askedImages, type ImagesSearch } from "./search";

const PAGE = "px-4 py-6 md:px-6 lg:px-8";
const SEARCH_DELAY_MS = 250;

/** The images it has, or the one that was opened from the list. */
export function ImagesTab() {
  const { image } = useSearch({ strict: false }) as ImagesSearch;
  return (
    <div className={PAGE}>{image === undefined ? <ImageList /> : <ImagePage key={image} name={image} />}</div>
  );
}

function ImageRow({ image, asked }: { image: RegistryImage; asked: ImagesSearch }) {
  const { t, i18n } = useTranslation("registry");
  const { project, service } = useServiceParams();
  const pushed = image.pushedAt === null ? NO_VALUE : formatRelativeTime(image.pushedAt, i18n.language);
  const tags = image.tags === null ? NO_VALUE : t("images.tagCount", { count: image.tags });
  return (
    <TR>
      <TD className="py-2">
        <Link
          to="/projects/$project/registry/$service/images"
          params={{ project, service }}
          search={{ ...asked, image: image.name }}
          className="font-mono text-sm [overflow-wrap:anywhere] hover:underline"
        >
          {image.name}
        </Link>
        <span className="block text-xs text-muted sm:hidden">{`${tags} · ${pushed}`}</span>
      </TD>
      <TD numeric className="max-sm:hidden">
        {image.tags ?? NO_VALUE}
      </TD>
      <TD numeric className="whitespace-nowrap">
        {formatBytes(image.bytes)}
      </TD>
      <TD className="whitespace-nowrap max-sm:hidden">
        <span title={image.pushedAt === null ? undefined : formatDateTime(image.pushedAt, i18n.language)}>
          {pushed}
        </span>
        {image.newestTag !== null && (
          <MonoValue value={image.newestTag} truncate className="ml-2 max-w-40 text-xs text-muted" />
        )}
      </TD>
      <TD numeric className="max-md:hidden">
        {image.downloads}
      </TD>
    </TR>
  );
}

function Pager({ found, asked }: { found: RegistryImagePage; asked: ImagesSearch }) {
  const { t } = useTranslation("registry");
  const navigate = useNavigate();
  const { page } = found;
  const last = Math.max(1, Math.ceil(found.found / REGISTRY_PAGE_SIZE));
  if (last === 1 && page === 1) {
    return null;
  }
  const first = (page - 1) * REGISTRY_PAGE_SIZE + 1;
  const turnTo = (to: number) =>
    navigate({ to: ".", search: { ...asked, page: to === 1 ? undefined : to } as ImagesSearch });
  return (
    <nav aria-label={t("images.pages")} className="flex flex-wrap items-center justify-between gap-3">
      <span className="text-sm text-muted tabular-nums">
        {t("images.range", {
          first,
          last: Math.min(first + REGISTRY_PAGE_SIZE - 1, found.found),
          count: found.found,
        })}
      </span>
      <span className="flex gap-2">
        <Button
          icon={<ChevronLeft aria-hidden="true" className="size-4" />}
          disabled={page <= 1}
          onClick={() => turnTo(page - 1)}
        >
          {t("images.previous")}
        </Button>
        <Button disabled={page >= last} onClick={() => turnTo(page + 1)}>
          {t("images.next")}
          <ChevronRight aria-hidden="true" className="size-4" />
        </Button>
      </span>
    </nav>
  );
}

/** Searches as someone types, once they pause, and keeps what they searched in the address. */
function useTypedSearch(asked: ImagesSearch) {
  const navigate = useNavigate();
  const [typed, setTyped] = useState(asked.search ?? "");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const search = (next: string, delay = SEARCH_DELAY_MS) => {
    setTyped(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const wanted = next.trim();
      void navigate({
        to: ".",
        search: {
          ...(asked.sort && { sort: asked.sort }),
          ...(wanted && { search: wanted }),
        } as ImagesSearch,
        replace: true,
      });
    }, delay);
  };
  return { typed, search };
}

/** A registry nobody has sent anything to yet: what to do, in the order it is done. */
function NoImages() {
  const { t } = useTranslation("registry");
  const { project, service } = useServiceParams();
  const { data: overview } = useQuery(registryQuery(project, service));
  const isCopy = (overview?.copyOf ?? null) !== null;
  const closed = !isCopy && overview?.accesses.total === 0;
  return (
    <div className="grid gap-6">
      <EmptyState
        illustration="no-services"
        title={t("images.empty.title")}
        description={t(`images.empty.${isCopy ? "copy" : closed ? "closed" : "open"}`)}
        action={
          closed && (
            <Link
              to="/projects/$project/registry/$service/accesses"
              params={{ project, service }}
              className="inline-flex h-8 items-center rounded-sm bg-accent px-3 text-sm font-medium text-on-accent hover:bg-accent-strong"
            >
              {t("images.empty.give")}
            </Link>
          )
        }
      />
      {overview !== undefined && overview.address !== null && (
        <div className="max-w-[700px]">
          <SendingCommands address={overview.address} />
        </div>
      )}
    </div>
  );
}

function ImageList() {
  const { t } = useTranslation(["registry", "common"]);
  const { project, service } = useServiceParams();
  const navigate = useNavigate();
  const { image: _, ...asked } = useSearch({ strict: false }) as ImagesSearch;
  const { typed, search } = useTypedSearch(asked);
  const { data: detail } = useQuery(serviceQuery(project, service));
  const { data, isPending, isError, error, refetch, isPlaceholderData } = useQuery({
    ...imagesQuery(project, service, askedImages(asked)),
    placeholderData: (previous) => previous,
  });

  if (detail?.stopped === true || detail?.status === "stopped") {
    return (
      <EmptyState
        illustration="service-stopped"
        title={t("images.stopped.title")}
        description={t("images.stopped.description")}
      />
    );
  }
  if (isPending) {
    return (
      <div className="grid max-w-[1100px] gap-3">
        <Skeleton className="h-8 max-w-80" />
        <Skeleton className="h-6" />
        <Skeleton className="h-6" />
        <Skeleton className="h-6" />
      </div>
    );
  }
  if (isError) {
    return detail?.status === "starting" || (detail?.activeAction ?? null) !== null ? (
      <EmptyState
        illustration="no-deployments"
        title={t("images.starting.title")}
        description={t("images.starting.description")}
      />
    ) : (
      <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
    );
  }
  if (data.total === 0) {
    return <NoImages />;
  }

  return (
    <div className="grid max-w-[1100px] grid-cols-[minmax(0,1fr)] gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <Input
          type="search"
          value={typed}
          onChange={(event) => search(event.currentTarget.value)}
          aria-label={t("images.search")}
          placeholder={t("images.search")}
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          className="min-w-0 flex-1 basis-56 sm:max-w-80"
        />
        <div className="w-64 max-sm:w-full">
          <Select
            aria-label={t("images.sort.label")}
            value={asked.sort ?? "pushed"}
            onValueChange={(sort) =>
              navigate({
                to: ".",
                search: {
                  ...(asked.search && { search: asked.search }),
                  ...(sort === "pushed" ? {} : { sort: sort as RegistryImageSort }),
                } as ImagesSearch,
                replace: true,
              })
            }
            options={registryImageSorts.map((value) => ({ value, label: t(`images.sort.${value}`) }))}
          />
        </div>
        <span aria-live="polite" className="text-sm text-muted tabular-nums">
          {asked.search === undefined
            ? t("images.count", { count: data.total })
            : t("images.foundOf", { found: data.found, count: data.total })}
        </span>
      </div>
      {data.partial && <p className="text-sm text-muted">{t("images.partial", { max: data.total })}</p>}
      {data.images.length === 0 ? (
        <div className="grid justify-items-start gap-3 border-t py-6">
          <p className="text-muted">
            {data.found > 0 ? t("images.pastLast") : t("images.none", { search: asked.search ?? "" })}
          </p>
          <Button onClick={() => search("", 0)}>{t("images.showAll")}</Button>
        </div>
      ) : (
        <div
          aria-busy={isPlaceholderData}
          className={cn("grid grid-cols-[minmax(0,1fr)] gap-4", isPlaceholderData && "opacity-60")}
        >
          <Table>
            <THead>
              <TR>
                <TH>{t("images.columns.name")}</TH>
                <TH numeric className="max-sm:hidden">
                  {t("images.columns.tags")}
                </TH>
                <TH numeric>{t("images.columns.size")}</TH>
                <TH className="max-sm:hidden">{t("images.columns.pushed")}</TH>
                <TH numeric className="max-md:hidden">
                  {t("images.columns.downloads")}
                </TH>
              </TR>
            </THead>
            <TBody>
              {data.images.map((image) => (
                <ImageRow key={image.name} image={image} asked={asked} />
              ))}
            </TBody>
          </Table>
          <Pager found={data} asked={asked} />
        </div>
      )}
    </div>
  );
}
