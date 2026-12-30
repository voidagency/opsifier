import type { ActionEntry } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "../../ui";
import { useActionFollower } from "../services/ActionFollower";
import { serviceKey } from "../services/api";
import { checkedDeploysQuery } from "./api";
import { CheckDeployDialog } from "./CheckDeployDialog";
import { checkedSummary } from "./words";

/**
 * Deploys a service with a check, from wherever its page offers it: opens the dialog, then says how it
 * ended, once. `onStarted` runs as soon as the panel has taken it on.
 */
export function useCheckedDeploy(
  { project, service }: { project: string; service: string },
  onStarted?: () => unknown,
): { ask: () => void; dialog: ReactNode } {
  const { t } = useTranslation(["service-checked-deploys", "common"]);
  const queryClient = useQueryClient();
  const follow = useActionFollower();
  const [open, setOpen] = useState(false);

  /** One that went back is an answer, said as one. The Action itself only has it in English. */
  const announce = async (ended: ActionEntry) => {
    const document = await queryClient
      .fetchQuery(checkedDeploysQuery(project, service))
      .catch(() => undefined);
    const deploy = document?.items.find(({ id }) => id === ended.id);
    if (deploy === undefined || deploy.status === "running") {
      toast.error(t("toast.failed"), ended.error ?? undefined);
    } else if (deploy.status === "kept") {
      toast.success(t("toast.kept"), checkedSummary(deploy, t));
    } else {
      const halfWay = deploy.status === "interrupted" && deploy.reason !== null;
      const title = halfWay ? "stuck" : deploy.status;
      toast.error(t(`toast.${title}`), checkedSummary(deploy, t));
    }
  };

  const started = (action: ActionEntry) => {
    follow(action.id, { success: () => void announce(action), failure: announce });
    void queryClient.invalidateQueries({ queryKey: serviceKey(project, service) });
    onStarted?.();
  };

  return {
    ask: () => setOpen(true),
    dialog: open ? (
      <CheckDeployDialog
        project={project}
        service={service}
        onClose={() => setOpen(false)}
        onStarted={started}
      />
    ) : null,
  };
}
