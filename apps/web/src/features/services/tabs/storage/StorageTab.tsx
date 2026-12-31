import type { MountEntry } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FileText, FolderInput, HardDrive, Pencil, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../../../lib/forms";
import {
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Lamp,
  MonoValue,
  Pictogram,
  type PictogramName,
  SectionIntro,
  Skeleton,
  Tooltip,
  toast,
} from "../../../../ui";
import { useCurrentUser } from "../../../auth/session";
import { VolumeBackupsSection } from "../../../backups/VolumeBackupsSection";
import { FileSourcesSection } from "../../../file-sources/FileSourcesSection";
import { useServiceParams } from "../../api";
import { storageApi, storageQuery } from "./api";
import { MountDialog, type MountDialogProps, type MountKind } from "./MountDialog";
import { UnkeptSection } from "./UnkeptSection";
import { volumeNameFor } from "./volume-name";

const mountPictograms: Record<MountEntry["type"], PictogramName> = {
  bind: "disk",
  volume: "volume",
  file: "logs",
};

type Pending =
  | { kind: "create"; mountKind: MountKind; volume?: MountDialogProps["volume"] }
  | { kind: "edit"; index: number; mount: MountEntry }
  | { kind: "delete"; index: number; mount: MountEntry };

export function StorageTab() {
  const { t } = useTranslation(["service-storage", "common"]);
  const { project, service } = useServiceParams();
  const queryClient = useQueryClient();
  const query = storageQuery(project, service);
  const { data, isPending, isError, error, refetch } = useQuery(query);
  const [pending, setPending] = useState<Pending | null>(null);
  const isAdmin = useCurrentUser()?.role === "admin";

  const refresh = () => queryClient.invalidateQueries({ queryKey: query.queryKey });
  const close = () => setPending(null);

  const adds = (
    <div className="flex flex-wrap gap-2">
      {isAdmin && (
        <Button
          icon={<FolderInput aria-hidden="true" className="size-4" />}
          onClick={() => setPending({ kind: "create", mountKind: "bind" })}
        >
          {t("add.bind")}
        </Button>
      )}
      <Button
        icon={<HardDrive aria-hidden="true" className="size-4" />}
        onClick={() => setPending({ kind: "create", mountKind: "volume" })}
      >
        {t("add.volume")}
      </Button>
      <Button
        icon={<FileText aria-hidden="true" className="size-4" />}
        onClick={() => setPending({ kind: "create", mountKind: "file" })}
      >
        {t("add.file")}
      </Button>
    </div>
  );

  const body = () => {
    if (isPending) {
      return <Skeleton className="h-6" />;
    }
    if (isError) {
      return <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />;
    }
    if (data.mounts.length === 0) {
      return (
        <EmptyState
          illustration="no-backups"
          title={t("empty.title")}
          description={t("empty.description")}
          action={adds}
        />
      );
    }
    return (
      <div className="grid gap-4">
        <ul className="border-y">
          {data.mounts.map((mount, index) => (
            <li
              key={`${mount.type}:${mount.mountPath}`}
              className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 border-b py-2.5 last:border-b-0"
            >
              <span className="inline-flex items-center gap-1.5 font-mono text-xs text-muted">
                <Pictogram name={mountPictograms[mount.type]} />
                {t(`kinds.${mount.type}`)}
              </span>
              <span className="grid min-w-0 gap-0.5">
                <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
                  <MonoValue
                    value={
                      mount.type === "bind"
                        ? mount.hostPath
                        : mount.type === "volume"
                          ? mount.name
                          : t("kinds.fileLabel")
                    }
                    truncate
                  />
                  <span aria-hidden="true" className="text-muted">
                    →
                  </span>
                  <MonoValue value={mount.mountPath} truncate />
                </span>
                {mount.type === "bind" && mount.risk !== null && (
                  <Lamp state="degraded" label={t(`riskBadge.${mount.risk}`)} showLabel />
                )}
              </span>
              <span className="flex items-center gap-1">
                <Tooltip content={t("edit")}>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={t("edit")}
                    onClick={() => setPending({ kind: "edit", index, mount })}
                  >
                    <Pencil aria-hidden="true" className="size-4" />
                  </Button>
                </Tooltip>
                <Tooltip content={t("delete")}>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={t("delete")}
                    onClick={() => setPending({ kind: "delete", index, mount })}
                  >
                    <Trash2 aria-hidden="true" className="size-4" />
                  </Button>
                </Tooltip>
              </span>
            </li>
          ))}
        </ul>
        {adds}
      </div>
    );
  };

  return (
    <>
      <section className="grid gap-x-10 gap-y-4 px-4 py-6 md:px-6 lg:grid-cols-[minmax(0,260px)_minmax(0,720px)] lg:px-8">
        <SectionIntro pictogram="volume" title={t("title")} description={t("description")} />
        {body()}

        {pending?.kind === "create" && (
          <MountDialog
            project={project}
            service={service}
            kind={pending.mountKind}
            volume={pending.volume}
            onClose={close}
            onSaved={refresh}
          />
        )}
        {pending?.kind === "edit" && (
          <MountDialog
            project={project}
            service={service}
            kind={pending.mount.type}
            editing={pending}
            onClose={close}
            onSaved={refresh}
          />
        )}

        <ConfirmDialog
          open={pending?.kind === "delete"}
          onOpenChange={(open) => !open && close()}
          title={t("deleteDialog.title")}
          description={
            pending?.kind === "delete"
              ? t("deleteDialog.description", { path: pending.mount.mountPath })
              : undefined
          }
          confirmLabel={t("deleteDialog.confirm")}
          onConfirm={async () => {
            if (pending?.kind === "delete") {
              await storageApi.remove(project, service, pending.index);
              await refresh();
              toast.success(t("deleted"), t("savedHint"));
            }
          }}
        />
      </section>
      <UnkeptSection
        onAdd={({ path, inImage }) => {
          const volumes = (data?.mounts ?? []).flatMap((mount) =>
            mount.type === "volume" ? [mount.name] : [],
          );
          const name = volumeNameFor(path, volumes);
          setPending({ kind: "create", mountKind: "volume", volume: { name, mountPath: path, inImage } });
        }}
      />
      <VolumeBackupsSection />
      <FileSourcesSection />
    </>
  );
}
