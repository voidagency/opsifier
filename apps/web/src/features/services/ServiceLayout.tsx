import { checkedDeployActionType, deployActionType, type ServiceDetail } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { Outlet, useNavigate } from "@tanstack/react-router";
import { ExternalLink, MoreHorizontal, Play, Rocket, RotateCw, Square } from "lucide-react";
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
  MonoValue,
  RetentionSummary,
  Skeleton,
  Tooltip,
  toast,
  useDocumentTitle,
} from "../../ui";
import { useProjectRole } from "../auth/identity";
import { useCheckedDeploy } from "../checked-deploys/useCheckedDeploy";
import { useServiceMove } from "../project-move/MoveService";
import { projectsKey } from "../projects/api";
import { useOpenSite } from "../server-purpose/open-site";
import { ConsoleButton, LogsButton } from "../service-runtime/RuntimeButtons";
import { useActionFollower } from "./ActionFollower";
import { serviceKey, servicesApi, useServiceParams } from "./api";
import { useServiceDetail } from "./detail";
import { NotesDialog } from "./NotesDialog";
import { RenameDialog } from "./RenameDialog";
import { ServiceHeader } from "./ServiceHeader";
import { awayReason } from "./serviceState";

export function ServiceToolbar({ detail }: { detail: ServiceDetail }) {
  const { t } = useTranslation(["services", "activity", "nodes", "service-checked-deploys", "common"]);
  const { project, service } = useServiceParams();
  const role = useProjectRole(project);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const follow = useActionFollower();
  const openSite = useOpenSite(detail.node ?? null);
  const openUrl = detail.primaryUrl;
  const [notesOpen, setNotesOpen] = useState(false);
  const [destroyOpen, setDestroyOpen] = useState(false);

  const refresh = () => queryClient.invalidateQueries({ queryKey: serviceKey(project, service) });
  const busy = detail.activeAction !== null;
  const deploying = [deployActionType, checkedDeployActionType].includes(detail.activeAction?.type ?? "");
  const stopped = detail.status === "stopped" || detail.stopped;
  const deployed = detail.status !== "undeployed";

  /** Starts an Action and reports its end, without marking anything done before the server does. */
  const start = async (run: () => Promise<{ id: string }>, success: string, failure: string) => {
    try {
      const action = await run();
      follow(action.id, {
        success: () => toast.success(success),
        failure: (ended) => toast.error(failure, ended.error ?? undefined),
      });
    } catch (error) {
      toast.error(failure, errorMessage(error, t));
    }
    await refresh();
  };

  const deploy = (options?: { force?: boolean }) =>
    start(
      () => servicesApi.deploy(project, service, options),
      t("toolbar.deployed"),
      t("toolbar.deployFailed"),
    );
  const stop = () =>
    start(() => servicesApi.stop(project, service), t("toolbar.stopped"), t("toolbar.stopFailed"));
  const startService = () =>
    start(() => servicesApi.start(project, service), t("toolbar.started"), t("toolbar.startFailed"));
  const restart = () =>
    start(() => servicesApi.restart(project, service), t("toolbar.restarted"), t("toolbar.restartFailed"));

  const destroy = async () => {
    await servicesApi.destroy(project, service, service);
    await queryClient.invalidateQueries({ queryKey: projectsKey });
    toast({ title: t("destroy.started", { name: service }) });
    await navigate({ to: "/projects/$project", params: { project } });
  };

  const busyReason = awayReason(detail, t) ?? (busy ? t("toolbar.busy") : undefined);
  const startStopReason = deployed ? busyReason : t("toolbar.notDeployed");
  const move = useServiceMove(detail, busyReason);
  // Its steps and its answer are in the deployments, wherever it was asked for.
  const checked = useCheckedDeploy({ project, service }, () =>
    navigate({ to: "/projects/$project/app/$service/deployments", params: { project, service } }),
  );

  return (
    <>
      <Button
        variant="primary"
        icon={<Rocket aria-hidden="true" className="size-4" />}
        pending={deploying}
        disabledReason={deploying ? undefined : busyReason}
        onClick={() => deploy()}
        data-tour="service-deploy"
      >
        {t("toolbar.deploy")}
      </Button>
      <Button
        size="icon"
        aria-label={stopped ? t("toolbar.start") : t("toolbar.stop")}
        tooltip={stopped ? t("toolbar.start") : t("toolbar.stop")}
        disabledReason={startStopReason}
        onClick={stopped ? startService : stop}
      >
        {stopped ? (
          <Play aria-hidden="true" className="size-4" />
        ) : (
          <Square aria-hidden="true" className="size-4" />
        )}
      </Button>
      <Button
        size="icon"
        aria-label={t("toolbar.restart")}
        tooltip={t("toolbar.restart")}
        disabledReason={startStopReason ?? (stopped ? t("toolbar.startFirst") : undefined)}
        onClick={restart}
      >
        <RotateCw aria-hidden="true" className="size-4" />
      </Button>
      <LogsButton project={project} service={service} />
      <ConsoleButton project={project} service={service} running={detail.replicas.running > 0} />
      {openUrl === null ? (
        <Button
          size="icon"
          aria-label={t("toolbar.open")}
          disabledReason={t("toolbar.noDomain")}
          data-tour="service-open"
        >
          <ExternalLink aria-hidden="true" className="size-4" />
        </Button>
      ) : (
        <Tooltip content={t("toolbar.open")}>
          <a
            href={openUrl}
            target="_blank"
            rel="noreferrer noopener"
            onClick={(event) => openSite(event, openUrl)}
            aria-label={t("toolbar.open")}
            data-tour="service-open"
            className="flex size-8 items-center justify-center rounded-sm border border-off hover:bg-wash"
          >
            <ExternalLink aria-hidden="true" className="size-4" />
          </a>
        </Tooltip>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={t("toolbar.more")}
          className="flex size-8 items-center justify-center rounded-sm border border-off hover:bg-wash data-[state=open]:bg-wash"
        >
          <MoreHorizontal aria-hidden="true" className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem onSelect={() => setNotesOpen(true)}>{t("toolbar.notes")}</DropdownMenuItem>
          {detail.type === "app" && role !== "viewer" && (
            <DropdownMenuItem
              disabledReason={startStopReason ?? (stopped ? t("toolbar.startFirst") : undefined)}
              onSelect={checked.ask}
            >
              {t("service-checked-deploys:menu")}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem disabledReason={busyReason} onSelect={() => deploy({ force: true })}>
            {t("toolbar.rebuild")}
          </DropdownMenuItem>
          {move.entry}
          <DropdownMenuSeparator />
          <DropdownMenuItem destructive onSelect={() => setDestroyOpen(true)}>
            {t("toolbar.destroy")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {move.dialogs}
      {checked.dialog}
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
        <RetentionSummary removed={t("destroy.removed")} kept={t("destroy.kept")} />
      </ConfirmDialog>
    </>
  );
}

/** The frame of every service tab: identity, toolbar, readings and the tab strip. */
export function ServiceLayout() {
  const { t } = useTranslation("services");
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
        toolbar={<ServiceToolbar detail={detail} />}
        onRename={() => setRenaming(true)}
      />
      <Outlet />
      <RenameDialog project={project} service={service} open={renaming} onOpenChange={setRenaming} />
    </>
  );
}
