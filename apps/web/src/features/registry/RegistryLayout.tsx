import type { ActionEntry, ServiceDetail } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Outlet, useNavigate } from "@tanstack/react-router";
import { MoreHorizontal, Play, Square } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import {
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  ErrorState,
  FormBanner,
  MonoValue,
  RetentionSummary,
  Skeleton,
  toast,
  useDocumentTitle,
} from "../../ui";
import { useServiceMove } from "../project-move/MoveService";
import { projectsKey } from "../projects/api";
import { LogsButton } from "../service-runtime/RuntimeButtons";
import { useActionFollower } from "../services/ActionFollower";
import { serviceKey, servicesApi, useServiceParams } from "../services/api";
import { useServiceDetail } from "../services/detail";
import { NotesDialog } from "../services/NotesDialog";
import { RenameDialog } from "../services/RenameDialog";
import { ServiceHeader } from "../services/ServiceHeader";
import { awayReason } from "../services/serviceState";
import { copiesQuery } from "./api";
import { nameIn } from "./copies-values";

/** What a deletion takes, and what it leaves on the other servers that have the same images. */
function DestroyEffects() {
  const { t } = useTranslation("registry");
  const { project, service } = useServiceParams();
  const { data } = useQuery(copiesQuery(project, service));
  const isCopy = data?.role === "copy";
  const copies = data === undefined || isCopy ? 0 : data.copies.length + data.hidden;
  return (
    <div className="grid gap-3">
      <RetentionSummary
        removed={
          isCopy
            ? t("destroy.removedCopy", { original: nameIn(project, data.original) })
            : t("destroy.removed")
        }
        kept={t("destroy.kept")}
      />
      {copies > 0 && <FormBanner tone="info">{t("destroy.copies", { count: copies })}</FormBanner>}
    </div>
  );
}

function RegistryToolbar({ detail }: { detail: ServiceDetail }) {
  const { t } = useTranslation(["registry", "services", "nodes", "common"]);
  const { project, service } = useServiceParams();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const follow = useActionFollower();
  const [notesOpen, setNotesOpen] = useState(false);
  const [destroyOpen, setDestroyOpen] = useState(false);

  const refresh = () => queryClient.invalidateQueries({ queryKey: serviceKey(project, service) });
  const stopped = detail.status === "stopped" || detail.stopped;
  const busyReason =
    awayReason(detail, t) ?? (detail.activeAction === null ? undefined : t("services:toolbar.busy"));
  const move = useServiceMove(detail, busyReason);

  const run = async (
    ask: (project: string, service: string) => Promise<ActionEntry>,
    words: "start" | "stop" | "redeploy",
  ) => {
    const failed = t(`toolbar.${words}.failed`);
    try {
      const action = await ask(project, service);
      follow(action.id, {
        success: () => toast.success(t(`toolbar.${words}.done`)),
        failure: (ended) => toast.error(failed, ended.error ?? undefined),
      });
    } catch (error) {
      toast.error(failed, errorMessage(error, t));
    }
    await refresh();
  };

  const destroy = async () => {
    await servicesApi.destroy(project, service, service);
    await queryClient.invalidateQueries({ queryKey: projectsKey });
    toast({ title: t("destroy.started", { name: service }) });
    await navigate({ to: "/projects/$project", params: { project } });
  };

  const turn = stopped ? "start" : "stop";
  const Icon = stopped ? Play : Square;
  return (
    <>
      <Button
        size="icon"
        aria-label={t(`toolbar.${turn}.action`)}
        tooltip={t(`toolbar.${turn}.action`)}
        disabledReason={detail.status === "undeployed" ? t("services:toolbar.notDeployed") : busyReason}
        onClick={() => run(servicesApi[turn], turn)}
      >
        <Icon aria-hidden="true" className="size-4" />
      </Button>
      <LogsButton project={project} service={service} />
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={t("services:toolbar.more")}
          className="flex size-8 items-center justify-center rounded-sm border border-off hover:bg-wash data-[state=open]:bg-wash"
        >
          <MoreHorizontal aria-hidden="true" className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem onSelect={() => setNotesOpen(true)}>
            {t("services:toolbar.notes")}
          </DropdownMenuItem>
          <DropdownMenuItem disabledReason={busyReason} onSelect={() => run(servicesApi.deploy, "redeploy")}>
            {t("toolbar.redeploy.action")}
          </DropdownMenuItem>
          {move.entry}
          <DropdownMenuSeparator />
          <DropdownMenuItem destructive onSelect={() => setDestroyOpen(true)}>
            {t("destroy.confirm")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {move.dialogs}
      <NotesDialog
        project={project}
        service={service}
        notes={detail.notes}
        open={notesOpen}
        onOpenChange={setNotesOpen}
      />
      <ConfirmDialog
        open={destroyOpen}
        onOpenChange={setDestroyOpen}
        title={t("destroy.title")}
        description={
          <>
            {t("destroy.description")} <MonoValue value={service} copy copyLabel={t("destroy.copyName")} />
          </>
        }
        confirmLabel={t("destroy.confirm")}
        confirmText={service}
        onConfirm={destroy}
      >
        <DestroyEffects />
      </ConfirmDialog>
    </>
  );
}

/** The frame of every registry tab: identity, toolbar, readings and the tab strip. */
export function RegistryLayout() {
  const { t } = useTranslation("registry");
  const { project, service } = useServiceParams();
  const { detail, error, refetch } = useServiceDetail(project, service);
  const [renaming, setRenaming] = useState(false);
  useDocumentTitle(service);

  if (detail === undefined) {
    return (
      <div className="px-4 py-6 md:px-6 lg:px-8">
        {error ? (
          <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
        ) : (
          <Skeleton className="h-16" />
        )}
      </div>
    );
  }

  return (
    <>
      <ServiceHeader
        project={project}
        service={service}
        detail={detail}
        toolbar={<RegistryToolbar detail={detail} />}
        onRename={() => setRenaming(true)}
      />
      <Outlet />
      <RenameDialog project={project} service={service} open={renaming} onOpenChange={setRenaming} />
    </>
  );
}
