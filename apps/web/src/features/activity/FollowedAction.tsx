import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { ActionLogDialog } from "./ActionLogDialog";
import { actionDetailQuery } from "./api";

const FOLLOW_MS = 2_000;

export interface FollowedAction {
  follow: (actionId: string) => void;
  /** For the page to hold: what the Action was started from may be gone before it ends. */
  dialog: ReactNode;
}

/** What an Action that takes a while is doing, line by line, and how it ended. */
export function useFollowedAction(): FollowedAction {
  const [actionId, setActionId] = useState<string | null>(null);
  const { data } = useQuery({
    ...actionDetailQuery(actionId ?? ""),
    enabled: actionId !== null,
    refetchInterval: ({ state }) => (state.data?.finishedAt == null ? FOLLOW_MS : false),
  });
  return {
    follow: setActionId,
    dialog: (
      <ActionLogDialog action={actionId === null ? null : (data ?? null)} onClose={() => setActionId(null)} />
    ),
  };
}
