import type { ImagesToPull, RegistryToPull, TagToPull } from "@opsifier/contract";
import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiError } from "../../../../lib/api";
import { formatBytes, formatDateTime, formatRelativeTime } from "../../../../lib/format";
import { Button, Skeleton } from "../../../../ui";
import { imagesToPullQuery, tagsToPullQuery } from "../../../registry/projects/api";
import { addressIn, readImage } from "../../../registry/projects/reference";
import type { ComboboxOption } from "./Combobox";
import { useDebounced } from "./useDebounced";

const NONE: ImagesToPull = { images: [], page: 1, found: 0, total: 0, partial: false, registries: [] };

/**
 * What the registries of this panel offer to a project, for the image being written. `state` is about that
 * image: `elsewhere` when it comes from none of them, `open` when it can be taken with no password, `closed`
 * when it can't, and `asking` until it is known.
 */
export function usePanelImages(project: string, written: string) {
  const { i18n } = useTranslation();
  const [typed, setTyped] = useState("");
  const search = useDebounced(readImage(typed).name);
  const { data: found = NONE } = useQuery({
    ...imagesToPullQuery(project, search),
    placeholderData: keepPreviousData,
  });

  const image = readImage(written);
  const isAtHome = (address: string | null) =>
    address !== null && found.registries.some((registry) => registry.address === address);
  const name = useDebounced(image.name);
  const address = addressIn(readImage(name));
  const versions = useInfiniteQuery({
    ...tagsToPullQuery(project, name),
    enabled: isAtHome(address) && name.length > (address?.length ?? 0) + 1,
  });
  // One that is there and does not answer only says so of an image the project can take.
  const isSilent = versions.error instanceof ApiError && versions.error.status === 503;
  const state = !isAtHome(addressIn(image))
    ? "elsewhere"
    : name !== image.name || versions.isPending
      ? "asking"
      : versions.data !== undefined || isSilent
        ? "open"
        : "closed";

  // Its address is only of use to tell two registries apart.
  const isAlone = found.registries.filter((registry) => registry.address !== null).length < 2;
  const options = found.images.map(({ image: full, newestTag, pushedAt }): ComboboxOption => {
    const sent = pushedAt === null ? null : formatRelativeTime(pushedAt, i18n.language);
    return {
      value: newestTag === null ? full : `${full}:${newestTag}`,
      label: isAlone ? full.slice((addressIn(readImage(full))?.length ?? -1) + 1) : full,
      note: [newestTag, sent].filter((part) => part !== null).join(" · ") || undefined,
    };
  });

  return {
    options,
    /** Whether the search found more than the list shows. */
    hasMore: found.found > found.images.length,
    registries: found.registries,
    state,
    isSilent,
    versions,
    image,
    /** Tells what somebody types, to look for, from what they choose, which is no search. */
    follow: (value: string) => setTyped(options.some((option) => option.value === value) ? "" : value),
  } as const;
}

type PanelImages = ReturnType<typeof usePanelImages>;

/** The registries whose images are missing from the list, and why. */
export function QuietRegistries({ registries }: { registries: readonly RegistryToPull[] }) {
  const { t } = useTranslation("service-source");
  const quiet = registries.filter(({ state }) => state !== "answering");
  if (quiet.length === 0) {
    return null;
  }
  return (
    <div className="grid gap-1 text-xs text-muted">
      {quiet.map(({ address, service, state }) => (
        <p key={`${address} ${service}`}>
          {t(`panel.states.${state as Exclude<typeof state, "answering">}`, {
            registry: address ?? service ?? t("panel.aRegistry"),
          })}
        </p>
      ))}
    </div>
  );
}

function VersionRow({
  version,
  group,
  isChosen,
  onChoose,
}: {
  version: TagToPull;
  group: string;
  isChosen: boolean;
  onChoose: () => void;
}) {
  const { i18n } = useTranslation();
  const id = useId();
  const { tag, pushedAt, bytes, platforms } = version;
  return (
    <label className="flex cursor-pointer items-center gap-2.5 border-b px-2.5 py-1.5 last:border-b-0 hover:bg-wash">
      <input
        type="radio"
        name={group}
        aria-labelledby={`${id}-tag`}
        aria-describedby={`${id}-about`}
        className="size-3.5 shrink-0 accent-accent"
        checked={isChosen}
        onChange={onChoose}
      />
      {/* What is said of a version goes under its name when there is no room beside it. */}
      <span className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-2.5">
        <span id={`${id}-tag`} className="min-w-0 font-mono text-sm [overflow-wrap:anywhere]">
          {tag}
        </span>
        <span id={`${id}-about`} className="flex shrink-0 items-center gap-2.5 text-xs text-muted">
          <span className="max-md:hidden">
            {platforms.map((platform) => platform.replace(/^linux\//, "")).join(", ")}
          </span>{" "}
          {pushedAt !== null && (
            <span className="whitespace-nowrap" title={formatDateTime(pushedAt, i18n.language)}>
              {formatRelativeTime(pushedAt, i18n.language)}
            </span>
          )}{" "}
          <span className="w-14 text-right whitespace-nowrap tabular-nums">{formatBytes(bytes)}</span>
        </span>
      </span>
    </label>
  );
}

/**
 * The versions of the image that is written, the last sent first. Choosing one writes it after the name.
 * `isRefused` is when the field already says what is wrong with the image: once is enough.
 */
export function PanelVersions({
  panel,
  isRefused,
  onChoose,
}: {
  panel: PanelImages;
  isRefused: boolean;
  onChoose: (image: string) => void;
}) {
  const { t } = useTranslation("service-source");
  const group = useId();
  const { state, isSilent, versions, image, registries } = panel;
  if (state === "elsewhere") {
    return null;
  }
  if (state === "closed") {
    return isRefused ? null : <p className="text-sm text-muted">{t("panel.none")}</p>;
  }
  if (isSilent) {
    // `QuietRegistries` says it too, of a registry that was quiet when the list was asked for.
    const host = addressIn(image);
    const isTold = registries.some(({ address, state }) => address === host && state !== "answering");
    return isTold ? null : <p className="text-sm text-muted">{t("panel.silent")}</p>;
  }
  const found = versions.data?.pages.flatMap(({ tags }) => tags) ?? [];
  const isChosen = ({ tag, digest }: TagToPull) =>
    image.digest === null
      ? tag === (image.tag ?? "latest")
      : digest === image.digest && (image.tag === null || image.tag === tag);
  return (
    <fieldset className="m-0 grid grid-cols-[minmax(0,1fr)] justify-items-start gap-1.5 border-0 p-0">
      <legend className="mb-1.5 text-sm font-medium">{t("panel.versions")}</legend>
      {state === "asking" ? (
        <>
          <span className="sr-only" role="status">
            {t("panel.loading")}
          </span>
          <Skeleton className="h-24 w-full" />
        </>
      ) : (
        <div className="max-h-72 w-full overflow-y-auto rounded-sm border">
          {found.map((version) => (
            <VersionRow
              key={version.tag}
              version={version}
              group={group}
              isChosen={isChosen(version)}
              onChoose={() => onChoose(`${image.name}:${version.tag}`)}
            />
          ))}
        </div>
      )}
      {versions.hasNextPage && (
        <Button
          variant="ghost"
          pending={versions.isFetchingNextPage}
          onClick={() => void versions.fetchNextPage()}
        >
          {t("panel.older")}
        </Button>
      )}
    </fieldset>
  );
}
