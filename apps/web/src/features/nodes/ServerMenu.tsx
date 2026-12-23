import type { ManagedNode } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  toast,
} from "../../ui";
import { nodesApi, nodesKey } from "./api";
import { MainServerDialog, NodeFormDialog } from "./NodeDialogs";
import type { PanelServerEntry } from "./servers";

/** Stops a server from taking new services, or lets it take some again. What it runs is left alone. */
export function useServerDoor(): (server: {
  node: ManagedNode | null;
  name: string;
  closed: boolean;
}) => Promise<void> {
  const { t } = useTranslation(["nodes", "common"]);
  const queryClient = useQueryClient();
  return async ({ node, name, closed }) => {
    try {
      await (node === null
        ? nodesApi.updateMain({ closed: !closed })
        : nodesApi.update(node.name, { closed: !closed }));
      await queryClient.invalidateQueries({ queryKey: nodesKey });
      toast.success(t(closed ? "closed.reopened" : "closed.done", { node: name }));
    } catch (failure) {
      toast.error(errorMessage(failure, t));
    }
  };
}

/** What an administrator does with a server from the pages that list them. */
export function ServerMenu({ server }: { server: PanelServerEntry }) {
  const { t } = useTranslation("nodes");
  const [editing, setEditing] = useState(false);
  const turn = useServerDoor();
  const { node, name, closed } = server;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="icon" variant="ghost" aria-label={t("page.menu", { node: name })}>
            <MoreHorizontal aria-hidden="true" className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem onSelect={() => setEditing(true)}>{t("page.edit")}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => turn(server)}>
            {t(closed ? "closed.reopen" : "closed.close")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {node === null ? (
        <MainServerDialog open={editing} onOpenChange={setEditing} />
      ) : (
        <NodeFormDialog node={node} open={editing} onOpenChange={setEditing} />
      )}
    </>
  );
}
