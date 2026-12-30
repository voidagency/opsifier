import type { ImageBuilder, ImageDestination } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { MoreHorizontal, Plus } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatRelativeTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  Badge,
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  ErrorState,
  Lamp,
  type PictogramName,
  SectionIntro,
  Skeleton,
  toast,
  type VisualState,
} from "../../ui";
import { useFollowedAction } from "../activity/FollowedAction";
import { useServerName } from "../nodes/servers";
import { imageBuildersQuery, imageBuildingApi, imageDestinationsQuery, useLiveImages } from "./api";
import { BuilderDialog } from "./BuilderDialog";
import { useBuildCalls } from "./calls";
import { useProblemWords } from "./parts";
import { RegistryDialog } from "./RegistryDialog";

const MB_PER_GB = 1024;

const builderStates: Record<ImageBuilder["status"], VisualState> = {
  idle: "stopped",
  preparing: "progress",
  ready: "running",
  failed: "failed",
};

/** A list of the page: its title, what it is for, and a button to add to it. */
function Part({
  pictogram,
  title,
  description,
  action,
  query,
  children,
}: {
  pictogram: PictogramName;
  title: string;
  description: string;
  action: ReactNode;
  query: { data: unknown; isError: boolean; error: unknown; refetch: () => unknown };
  children: ReactNode;
}) {
  const { t } = useTranslation(["settings-image-building", "common"]);
  return (
    <section className="grid grid-cols-1 gap-3" aria-label={title}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <SectionIntro pictogram={pictogram} title={title} description={description} />
        {action}
      </div>
      {query.data !== undefined ? (
        children
      ) : query.isError ? (
        <ErrorState message={errorMessage(query.error, t)} onRetry={() => query.refetch()} />
      ) : (
        <Skeleton className="h-20" />
      )}
    </section>
  );
}

function RowMenu({ label, children }: { label: string; children: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={label}
          icon={<MoreHorizontal aria-hidden="true" className="size-4" />}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}

function BuilderRow({
  builder,
  onEdit,
  onRemove,
}: {
  builder: ImageBuilder;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const { t, i18n } = useTranslation("settings-image-building");
  const nameOf = useServerName();
  const said = useProblemWords();
  const { server, status, engine, platforms, mirror, preparedAt, running, waiting, problem } = builder;
  const facts = [
    t(`builder.status.${status}`),
    engine !== null && `BuildKit ${engine}`,
    preparedAt !== null && t("builder.prepared", { when: formatRelativeTime(preparedAt, i18n.language) }),
    running > 0 && t("builder.running", { count: running }),
    waiting > 0 && t("builder.waiting", { count: waiting }),
  ].filter(Boolean);
  const limits = [
    t("builder.cores", { count: builder.cpus }),
    t("builder.gigabytes", { size: builder.memoryMb / MB_PER_GB }),
    t("builder.together", { count: builder.atOnce }),
    t("builder.kept", { size: builder.cacheGb }),
  ];
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 border-b py-3 last:border-b-0">
      <span className="mt-0.5 inline-flex">
        <Lamp state={builderStates[status]} label={t(`builder.status.${status}`)} />
      </span>
      <div className="grid grid-cols-1 min-w-0 gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium">{nameOf(server)}</span>
          {builder.isDefault && <Badge>{t("builder.default")}</Badge>}
        </div>
        <p className="text-xs text-muted">{limits.join(" · ")}</p>
        {platforms.length > 0 && (
          <p className="text-xs text-muted">
            {platforms
              .map(({ platform, way }) =>
                t(`builder.way.${way}`, {
                  processor: t(platform === "linux/amd64" ? "builder.intel" : "builder.arm"),
                }),
              )
              .join(" · ")}
          </p>
        )}
        {mirror !== null && (
          <p className="text-xs text-muted">{t("builder.through", { registry: mirror.name })}</p>
        )}
        <p className="text-xs text-muted">{facts.join(" · ")}</p>
        {problem !== null && <p className="text-xs text-bad wrap-anywhere">{said(problem)}</p>}
      </div>
      <RowMenu label={t("builder.actions", { server: nameOf(server) })}>
        <DropdownMenuItem onSelect={onEdit}>{t("builder.change")}</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem destructive onSelect={onRemove}>
          {t("builder.remove")}
        </DropdownMenuItem>
      </RowMenu>
    </li>
  );
}

function RegistryRow({
  registry,
  onEdit,
  onCheck,
  onRemove,
}: {
  registry: ImageDestination;
  onEdit: () => void;
  onCheck: () => Promise<void>;
  onRemove: () => void;
}) {
  const { t, i18n } = useTranslation("settings-image-building");
  const said = useProblemWords();
  const { name, address, username, images, lastCheckAt, problem } = registry;
  const facts = [
    t("registry.images", { count: images }),
    lastCheckAt !== null && t("registry.checked", { when: formatRelativeTime(lastCheckAt, i18n.language) }),
  ].filter(Boolean);
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 border-b py-3 last:border-b-0">
      <span className="mt-0.5 inline-flex">
        <Lamp
          state={problem !== null ? "failed" : lastCheckAt === null ? "unknown" : "running"}
          label={t(problem !== null ? "registry.refused" : "registry.fine")}
        />
      </span>
      <div className="grid grid-cols-1 min-w-0 gap-1">
        <span className="text-sm font-medium">{name}</span>
        <p className="font-mono text-xs text-muted wrap-anywhere">{`${username} @ ${address}`}</p>
        <p className="text-xs text-muted">{facts.join(" · ")}</p>
        {problem !== null && <p className="text-xs text-bad wrap-anywhere">{said(problem)}</p>}
      </div>
      <span className="flex items-center gap-1">
        <Button size="sm" onClick={onCheck}>
          {t("registry.check")}
        </Button>
        <RowMenu label={t("registry.actions", { name })}>
          <DropdownMenuItem onSelect={onEdit}>{t("registry.change")}</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem destructive onSelect={onRemove}>
            {t("registry.remove")}
          </DropdownMenuItem>
        </RowMenu>
      </span>
    </li>
  );
}

type Open =
  | { kind: "builder"; builder: ImageBuilder | null }
  | { kind: "removeBuilder"; server: string }
  | { kind: "registry"; registry: ImageDestination | null }
  | { kind: "removeRegistry"; registry: ImageDestination };

/** Which servers build images, how much of them they may take, and the registries the images go to. */
export function ImageBuildingPage() {
  const { t } = useTranslation(["settings-image-building", "common"]);
  const nameOf = useServerName();
  const { refresh } = useBuildCalls();
  const builders = useQuery(imageBuildersQuery);
  const registries = useQuery(imageDestinationsQuery);
  const [open, setOpen] = useState<Open | null>(null);
  const log = useFollowedAction();
  useLiveImages();
  const close = () => setOpen(null);
  const check = async ({ id, name }: ImageDestination) => {
    try {
      const { problem } = await imageBuildingApi.checkDestination(id);
      if (problem === null) {
        toast.success(t("registry.works", { name }));
      } else {
        toast.error(t("registry.fails", { name }));
      }
    } catch (failure) {
      toast.error(t("registry.fails", { name }), errorMessage(failure, t));
    }
    await refresh();
  };
  return (
    <div className="grid grid-cols-1 max-w-[900px] gap-10 px-4 py-6 md:px-6 lg:px-8">
      <p className="text-sm text-muted">{t("intro")}</p>
      <Part
        pictogram="node"
        title={t("builder.title")}
        description={t("builder.explain")}
        query={builders}
        action={
          <Button
            size="sm"
            icon={<Plus aria-hidden="true" className="size-4" />}
            onClick={() => setOpen({ kind: "builder", builder: null })}
          >
            {t("builder.add")}
          </Button>
        }
      >
        {builders.data?.items.length === 0 ? (
          <EmptyState
            illustration="no-services"
            title={t("builder.none")}
            description={t("builder.noneHint")}
          />
        ) : (
          <ul className="border-t">
            {builders.data?.items.map((builder) => (
              <BuilderRow
                key={builder.server}
                builder={builder}
                onEdit={() => setOpen({ kind: "builder", builder })}
                onRemove={() => setOpen({ kind: "removeBuilder", server: builder.server })}
              />
            ))}
          </ul>
        )}
      </Part>
      <Part
        pictogram="image"
        title={t("registry.title")}
        description={t("registry.explain")}
        query={registries}
        action={
          <Button
            size="sm"
            icon={<Plus aria-hidden="true" className="size-4" />}
            onClick={() => setOpen({ kind: "registry", registry: null })}
          >
            {t("registry.add")}
          </Button>
        }
      >
        {registries.data?.items.length === 0 ? (
          <EmptyState
            illustration="no-domains"
            title={t("registry.none")}
            description={t("registry.noneHint")}
          />
        ) : (
          <ul className="border-t">
            {registries.data?.items.map((registry) => (
              <RegistryRow
                key={registry.id}
                registry={registry}
                onEdit={() => setOpen({ kind: "registry", registry })}
                onCheck={() => check(registry)}
                onRemove={() => setOpen({ kind: "removeRegistry", registry })}
              />
            ))}
          </ul>
        )}
      </Part>
      {open?.kind === "builder" && (
        <BuilderDialog
          builder={open.builder}
          taken={builders.data?.items.map(({ server }) => server) ?? []}
          onClose={close}
          onStarted={log.follow}
        />
      )}
      {open?.kind === "registry" && <RegistryDialog registry={open.registry} onClose={close} />}
      <ConfirmDialog
        open={open?.kind === "removeBuilder"}
        onOpenChange={(next) => !next && close()}
        title={
          open?.kind === "removeBuilder" ? t("builder.removeTitle", { server: nameOf(open.server) }) : ""
        }
        description={t("builder.removeHint")}
        confirmLabel={t("builder.remove")}
        onConfirm={async () => {
          if (open?.kind === "removeBuilder") {
            const { id } = await imageBuildingApi.removeBuilder(open.server);
            await refresh();
            log.follow(id);
          }
        }}
      />
      <ConfirmDialog
        open={open?.kind === "removeRegistry"}
        onOpenChange={(next) => !next && close()}
        title={open?.kind === "removeRegistry" ? t("registry.removeTitle", { name: open.registry.name }) : ""}
        description={t("registry.removeHint")}
        confirmLabel={t("registry.remove")}
        onConfirm={async () => {
          if (open?.kind === "removeRegistry") {
            await imageBuildingApi.removeDestination(open.registry.id);
            await refresh();
          }
        }}
      />
      {log.dialog}
    </div>
  );
}
