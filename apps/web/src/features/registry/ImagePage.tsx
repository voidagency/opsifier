import {
  type ImageUser,
  type ImageUsers,
  REGISTRY_COPY_KEPT_DAYS,
  type RegistryImageDetail,
  type RegistryTag,
} from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearch } from "@tanstack/react-router";
import { ArrowLeft, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { isApiError } from "../../lib/api";
import { formatBytes, formatDateTime, formatRelativeTime, NO_VALUE } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  Badge,
  Button,
  ConfirmDialog,
  CopyButton,
  EmptyState,
  ErrorState,
  FormBanner,
  Lamp,
  MonoValue,
  Pictogram,
  RetentionSummary,
  Skeleton,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  toast,
} from "../../ui";
import { useProjectRole } from "../auth/identity";
import { useServiceParams } from "../services/api";
import { imageQuery, imageUsersQuery, registryApi, registryKey, registryQuery } from "./api";
import { Commands, pullCommand } from "./Commands";
import type { ImagesSearch } from "./search";

/** Enough of a digest to tell two images apart, the way Docker shortens it. */
const shortDigest = (digest: string): string => digest.replace(/^sha256:/, "").slice(0, 12);

const nameOf = ({ projectName, serviceName }: ImageUser): string => `${projectName}/${serviceName}`;

/** What a service names: a tag, a digest, or any version when a stack leaves it to a variable. */
const versionOf = ({ tag, digest }: ImageUser): string =>
  tag ?? (digest === null ? "*" : shortDigest(digest));

/** One service, with the versions it is set to or runs, and those it only keeps to go back to. */
interface ImageService {
  user: ImageUser;
  used: ImageUser[];
  kept: ImageUser[];
}

function servicesOf(users: readonly ImageUser[]): ImageService[] {
  const services = new Map<string, ImageService>();
  for (const user of users) {
    const key = `${user.node ?? ""} ${nameOf(user)}`;
    const service = services.get(key) ?? { user, used: [], kept: [] };
    service[user.kept ? "kept" : "used"].push(user);
    services.set(key, service);
  }
  return [...services.values()];
}

/** The services one tag matters to: those that use it, and those that only keep it. */
function usersOf(tag: RegistryTag, users: ImageUsers | undefined) {
  const services = servicesOf(
    users?.users.filter((user) => user.tag === tag.tag || user.digest === tag.digest) ?? [],
  );
  return {
    using: services.filter(({ used }) => used.length > 0).map(({ user }) => nameOf(user)),
    keeping: services.filter(({ used }) => used.length === 0).map(({ user }) => nameOf(user)),
  };
}

function BackToImages() {
  const { t } = useTranslation("registry");
  const { project, service } = useServiceParams();
  const { image: _, ...asked } = useSearch({ strict: false }) as ImagesSearch;
  return (
    <Link
      to="/projects/$project/registry/$service/images"
      params={{ project, service }}
      search={asked}
      className="inline-flex items-center gap-1.5 text-sm text-muted hover:text-ink"
    >
      <ArrowLeft aria-hidden="true" className="size-4" />
      {t("image.back")}
    </Link>
  );
}

function TagRow({
  image,
  tag,
  address,
  users,
  onDelete,
}: {
  image: string;
  tag: RegistryTag;
  address: string | null;
  users: ReturnType<typeof usersOf>;
  onDelete: () => void;
}) {
  const { t, i18n } = useTranslation("registry");
  const { project } = useServiceParams();
  const viewer = useProjectRole(project) === "viewer";
  const { using, keeping } = users;
  const pushed = tag.pushedAt === null ? NO_VALUE : formatRelativeTime(tag.pushedAt, i18n.language);
  const dates = [
    tag.pushedAt === null ? null : t("image.pushedAt", { when: formatDateTime(tag.pushedAt, i18n.language) }),
    tag.builtAt === null ? null : t("image.builtAt", { when: formatDateTime(tag.builtAt, i18n.language) }),
  ].filter((line) => line !== null);
  const platforms = tag.platforms.join(", ") || NO_VALUE;
  return (
    <TR>
      <TD className="py-2">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="inline-flex min-w-0 items-center gap-1 font-mono text-sm">
            <span className="min-w-0 [overflow-wrap:anywhere]">{tag.tag}</span>
            {address !== null && (
              <CopyButton
                value={`${address}/${image}:${tag.tag}`}
                label={t("image.copyTag", { tag: tag.tag })}
              />
            )}
          </span>
          {using.length > 0 ? (
            <span title={using.join(", ")}>
              <Badge tone="accent">{t("image.used", { count: using.length })}</Badge>
            </span>
          ) : (
            keeping.length > 0 && (
              <span title={keeping.join(", ")}>
                <Badge>{t("image.kept", { count: keeping.length })}</Badge>
              </span>
            )
          )}
        </span>
        <span className="block text-xs text-muted md:hidden">{`${platforms} · ${pushed}`}</span>
      </TD>
      <TD mono className="max-md:hidden">
        {platforms}
      </TD>
      <TD numeric className="whitespace-nowrap">
        {formatBytes(tag.bytes)}
      </TD>
      <TD className="whitespace-nowrap max-md:hidden">
        <span title={dates.join("\n")}>{pushed}</span>
      </TD>
      <TD numeric className="max-lg:hidden">
        {tag.downloads}
      </TD>
      <TD className="whitespace-nowrap max-lg:hidden">
        <span className="inline-flex items-center gap-1 font-mono text-xs" title={tag.digest}>
          {shortDigest(tag.digest)}
          <CopyButton value={tag.digest} label={t("image.copyDigest", { tag: tag.tag })} />
        </span>
      </TD>
      <TD className="text-right whitespace-nowrap">
        <Button
          size="icon"
          variant="ghost"
          aria-label={t("image.delete.open", { tag: tag.tag })}
          tooltip={t("image.delete.action")}
          disabledReason={viewer ? t("image.delete.viewer") : undefined}
          onClick={onDelete}
        >
          <Trash2 aria-hidden="true" className="size-4" />
        </Button>
      </TD>
    </TR>
  );
}

/** What the panel can't tell about who uses an image. Never left out: an empty list would read as "nobody". */
function Unknowns({ users }: { users: ImageUsers }) {
  const { t } = useTranslation("registry");
  const lines = [
    users.hidden > 0 ? t("users.hidden", { count: users.hidden }) : null,
    users.missing.length > 0
      ? t("users.missing", { servers: users.missing.join(", "), count: users.missing.length })
      : null,
    users.unasked ? t("users.unasked") : null,
    t("users.outside"),
  ].filter((line) => line !== null);
  return (
    <ul className="grid max-w-[70ch] gap-1 text-sm text-muted">
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  );
}

function UsedBy({ addresses, image }: { addresses: readonly string[]; image: RegistryImageDetail }) {
  const { t } = useTranslation(["registry", "common"]);
  const { data, isPending, isError, error, refetch } = useQuery(imageUsersQuery(addresses, image.name));
  // Only when every tag is listed, and never for a digest: an image can still be there without its tag.
  const gone = ({ tag, digest }: ImageUser) =>
    tag !== null &&
    digest === null &&
    image.total === image.tags.length &&
    !image.tags.some((known) => known.tag === tag);
  if (addresses.length === 0) {
    return null;
  }
  return (
    <section className="grid gap-3">
      <h3 className="eyebrow">{t("users.title")}</h3>
      {isPending ? (
        <Skeleton className="h-6 max-w-80" />
      ) : isError ? (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span>{errorMessage(error, t)}</span>
          <Button size="sm" onClick={() => refetch()}>
            {t("common:actions.retry")}
          </Button>
        </div>
      ) : (
        <>
          {data.users.length === 0 ? (
            <p className="text-sm">{t("users.none")}</p>
          ) : (
            <ul className="max-w-[700px] border-y">
              {servicesOf(data.users).map(({ user, used, kept }) => (
                <li
                  key={`${user.node ?? ""} ${nameOf(user)}`}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b py-2 text-sm last:border-b-0"
                >
                  <Pictogram name="app" size={16} className="text-muted" />
                  <Link
                    // Sends a service of another type on to its own page.
                    to="/projects/$project/app/$service"
                    params={{ project: user.projectName, service: user.serviceName }}
                    className="min-w-0 flex-1 basis-44 font-mono text-sm [overflow-wrap:anywhere] hover:underline"
                  >
                    {nameOf(user)}
                  </Link>
                  {user.node !== null && <span className="text-muted">{t("users.on", user)}</span>}
                  {used.some(gone) && (
                    <span title={t("users.goneWhy")}>
                      <Lamp state="degraded" label={t("users.gone")} showLabel />
                    </span>
                  )}
                  {[...new Set(used.map(versionOf))].map((version) => (
                    <MonoValue key={version} value={version} truncate className="text-xs text-muted" />
                  ))}
                  {kept.length > 0 && (
                    <span className="w-full pl-7 text-xs text-muted [overflow-wrap:anywhere]">
                      {t("users.keeps", { tags: [...new Set(kept.map(versionOf))].join(", ") })}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
          <Unknowns users={data} />
        </>
      )}
    </section>
  );
}

function DeleteTagDialog({
  image,
  tag,
  isCopy,
  users,
  onClose,
}: {
  image: string;
  tag: RegistryTag | null;
  /** Whether the registry is a copy of another, which has most of its versions as well. */
  isCopy: boolean;
  /** Undefined while the panel does not know who uses the image. */
  users: ImageUsers | undefined;
  onClose: () => void;
}) {
  const { t } = useTranslation("registry");
  const { project, service } = useServiceParams();
  const queryClient = useQueryClient();
  const { using, keeping } = tag === null ? { using: [], keeping: [] } : usersOf(tag, users);
  const known = [...using, ...keeping];
  const unsure = users === undefined || users.missing.length > 0 || users.unasked || users.hidden > 0;
  return (
    <ConfirmDialog
      open={tag !== null}
      onOpenChange={(open) => !open && onClose()}
      title={t("image.delete.title")}
      description={
        tag === null ? undefined : (
          <>
            {t("image.delete.about")}{" "}
            <span className="font-mono [overflow-wrap:anywhere]">{`${image}:${tag.tag}`}</span>
          </>
        )
      }
      confirmLabel={t("image.delete.confirm")}
      confirmText={tag?.tag}
      onConfirm={async () => {
        if (tag === null) {
          return;
        }
        await registryApi.deleteTag(project, service, image, tag.tag);
        await queryClient.invalidateQueries({ queryKey: registryKey(project, service) });
        toast.success(t("image.delete.done", { tag: tag.tag }));
      }}
    >
      <div className="grid gap-3">
        {isCopy && (
          <FormBanner tone="info">{t("image.delete.copy", { count: REGISTRY_COPY_KEPT_DAYS })}</FormBanner>
        )}
        {using.length > 0 && (
          <FormBanner title={t("image.delete.used", { count: using.length })}>
            <span className="font-mono text-xs [overflow-wrap:anywhere]">{using.join(", ")}</span>
            <span className="mt-1 block">{t("image.delete.usedWhy")}</span>
          </FormBanner>
        )}
        {keeping.length > 0 && (
          <FormBanner tone="warning" title={t("image.delete.keeping", { count: keeping.length })}>
            <span className="font-mono text-xs [overflow-wrap:anywhere]">{keeping.join(", ")}</span>
            <span className="mt-1 block">{t("image.delete.keepingWhy")}</span>
          </FormBanner>
        )}
        <RetentionSummary removed={t("image.delete.removed")} kept={t("image.delete.kept")} />
        <p className="text-sm text-muted">
          {t(known.length === 0 && unsure ? "image.delete.unsure" : "image.delete.outside")}
        </p>
      </div>
    </ConfirmDialog>
  );
}

/** One image: its tags, the latest first, and who uses it as far as this panel can know. */
export function ImagePage({ name }: { name: string }) {
  const { t } = useTranslation(["registry", "common"]);
  const { project, service } = useServiceParams();
  const { data, isPending, isError, error, refetch } = useQuery(imageQuery(project, service, name));
  const { data: overview } = useQuery(registryQuery(project, service));
  const address = overview?.address ?? null;
  const addresses = address === null ? [] : [address, ...(overview?.otherAddresses ?? [])];
  const { data: users } = useQuery(imageUsersQuery(addresses, name));
  const [deleting, setDeleting] = useState<RegistryTag | null>(null);
  const gone = isApiError(error) && error.status === 404;

  return (
    <div className="grid max-w-[1100px] grid-cols-[minmax(0,1fr)] gap-6">
      <div className="grid justify-items-start gap-2">
        <BackToImages />
        <h2 className="flex max-w-full items-center gap-2 text-md font-medium">
          <Pictogram name="image" className="shrink-0 text-muted" />
          <span className="min-w-0 font-mono [overflow-wrap:anywhere]">{name}</span>
          {address !== null && <CopyButton value={`${address}/${name}`} label={t("image.copyName")} />}
        </h2>
      </div>
      {isPending ? (
        <Skeleton className="h-24" />
      ) : gone ? (
        <EmptyState
          illustration="not-found"
          title={t("image.gone.title")}
          description={t("image.gone.description")}
        />
      ) : isError ? (
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      ) : (
        <>
          <div className="grid gap-2">
            <Table>
              <THead>
                <TR>
                  <TH>{t("image.columns.tag")}</TH>
                  <TH className="max-md:hidden">{t("image.columns.platforms")}</TH>
                  <TH numeric>{t("image.columns.size")}</TH>
                  <TH className="max-md:hidden">{t("image.columns.pushed")}</TH>
                  <TH numeric className="max-lg:hidden">
                    {t("image.columns.downloads")}
                  </TH>
                  <TH className="max-lg:hidden">{t("image.columns.digest")}</TH>
                  <TH>
                    <span className="sr-only">{t("image.columns.actions")}</span>
                  </TH>
                </TR>
              </THead>
              <TBody>
                {data.tags.map((tag) => (
                  <TagRow
                    key={tag.tag}
                    image={name}
                    tag={tag}
                    address={address}
                    users={usersOf(tag, users)}
                    onDelete={() => setDeleting(tag)}
                  />
                ))}
              </TBody>
            </Table>
            {data.total > data.tags.length && (
              <p className="text-sm text-muted">
                {t("image.more", { shown: data.tags.length, count: data.total })}
              </p>
            )}
            <p className="text-xs text-muted">{t("image.sizeHint")}</p>
          </div>
          <UsedBy addresses={addresses} image={data} />
          {address !== null && data.tags[0] !== undefined && (
            <div className="max-w-[700px]">
              <Commands label={t("use.download")} commands={[pullCommand(address, name, data.tags[0].tag)]} />
            </div>
          )}
        </>
      )}
      <DeleteTagDialog
        image={name}
        tag={deleting}
        isCopy={(overview?.copyOf ?? null) !== null}
        users={users}
        onClose={() => setDeleting(null)}
      />
    </div>
  );
}
