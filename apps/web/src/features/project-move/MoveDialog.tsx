import type { ActionEntry } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import { Button, Checkbox, ConfirmDialog, ErrorState, Skeleton } from "../../ui";
import { NodeField } from "../nodes/NodeField";
import { refusalOf, useServerName, useServers } from "../nodes/servers";
import { projectsKey } from "../projects/api";
import { movePlanQuery, projectMoveApi } from "./api";
import { MovePlan } from "./MovePlan";

/**
 * Where a project goes, or one of its services, what that would do as both servers see it, then the name to
 * confirm.
 */
export function MoveDialog({
  project,
  service = null,
  from,
  onClose,
  onStarted,
}: {
  project: string;
  /** The one service that goes. Everything the project has there without it. */
  service?: string | null;
  /** The server it leaves, by the name of its node, or `main`. */
  from: string;
  onClose: () => void;
  onStarted: (action: ActionEntry) => void;
}) {
  const { t } = useTranslation(["project-move", "common"]);
  const queryClient = useQueryClient();
  const nameOf = useServerName();
  const others = useServers().filter(({ key }) => key !== from);
  const [picked, setPicked] = useState<string | null>(null);
  const [connected, setConnected] = useState(true);
  const to = picked ?? others.find((server) => refusalOf(server) === null)?.key ?? null;
  const { data, error, isFetching, refetch } = useQuery({
    ...movePlanQuery({ project, service, from, to: to ?? "", privateNetwork: connected }),
    enabled: to !== null,
    // The same way, asked with the network or without it: what is being read stays there meanwhile.
    placeholderData: (previous) => (previous?.to === to ? previous : undefined),
  });
  const ready = data !== undefined && error === null;
  const blocked = ready && data.blockers.length > 0;
  const goes = service ?? project;

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      size="md"
      tone="primary"
      title={t("dialog.title", { project: goes })}
      description={
        service === null
          ? t("dialog.description", { from: nameOf(from) })
          : t("dialog.serviceDescription", { service, project, from: nameOf(from) })
      }
      confirmLabel={to === null ? t("button") : t("dialog.submit", { to: nameOf(to) })}
      confirmText={goes}
      unavailable={
        to === null
          ? t("dialog.nowhere")
          : blocked
            ? t("dialog.blocked")
            : ready && !isFetching
              ? undefined
              : t("dialog.unread")
      }
      onConfirm={async () => {
        const action = await projectMoveApi.move(project, {
          from,
          to: to ?? "",
          ...(service === null ? {} : { service, privateNetwork: connected }),
          confirm: goes,
        });
        await queryClient.invalidateQueries({ queryKey: projectsKey });
        onStarted(action);
      }}
    >
      {to === null ? (
        <p className="text-sm">{t("dialog.nowhere")}</p>
      ) : (
        <>
          <NodeField
            value={to}
            onChange={setPicked}
            among={others}
            label={t("dialog.to")}
            hint={t("dialog.toHint")}
          />
          {error !== null ? (
            <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
          ) : data === undefined ? (
            <div role="status" className="grid gap-2">
              <p className="text-sm text-muted">{t("dialog.checking")}</p>
              <Skeleton className="h-24" />
            </div>
          ) : (
            <>
              {!data.privateNetwork.enabled && (data.privateNetwork.turnsOn || !connected) && (
                <Checkbox
                  checked={connected}
                  onChange={(event) => setConnected(event.currentTarget.checked)}
                  label={t("network.label", { project })}
                  hint={t(data.privateNetwork.needed ? "network.needed" : "network.unseen")}
                />
              )}
              <MovePlan project={project} plan={data} />
            </>
          )}
          {blocked && (
            <Button size="sm" className="justify-self-start" pending={isFetching} onClick={() => refetch()}>
              {t("dialog.again")}
            </Button>
          )}
        </>
      )}
    </ConfirmDialog>
  );
}
