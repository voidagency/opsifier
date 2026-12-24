import { MAIN_NODE, type ServiceDetail } from "@opsifier/contract";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { DropdownMenuItem } from "../../ui";
import { useFollowedAction } from "../activity/FollowedAction";
import { useCurrentUser } from "../auth/session";
import { useServers } from "../nodes/servers";
import { MoveDialog } from "./MoveDialog";

/**
 * Moves one service to another server from the menu of its page: the entry of the menu, and what it opens,
 * which goes beside the menu. Both are nothing on a panel with one server, and for who can't move anything.
 */
export function useServiceMove(
  { projectName: project, name: service, node }: Pick<ServiceDetail, "projectName" | "name" | "node">,
  /** Why nothing can be asked of the service for now. */
  disabledReason?: string,
): { entry: ReactNode; dialogs: ReactNode } {
  const { t } = useTranslation("project-move");
  const administrator = useCurrentUser()?.role === "admin";
  const several = useServers().length > 1;
  const [open, setOpen] = useState(false);
  const log = useFollowedAction();
  if (!administrator || !several) {
    return { entry: null, dialogs: null };
  }
  return {
    entry: (
      <DropdownMenuItem disabledReason={disabledReason} onSelect={() => setOpen(true)}>
        {t("serviceButton")}
      </DropdownMenuItem>
    ),
    dialogs: (
      <>
        {open && (
          <MoveDialog
            project={project}
            service={service}
            from={node ?? MAIN_NODE}
            onClose={() => setOpen(false)}
            onStarted={({ id }) => log.follow(id)}
          />
        )}
        {log.dialog}
      </>
    ),
  };
}
