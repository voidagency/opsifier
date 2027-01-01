import { type ActionEntry, describeOutsideLogCount, type OutsideSite } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { Language } from "../../i18n";
import { toast } from "../../ui";
import { refreshOutsideSites } from "../outside-sites/api";
import { useActionFollower } from "../services/ActionFollower";
import { outsideLogsApi } from "./api";

/** Shows a count that was just asked for, and tells how it ended, once and where it was asked. */
export function useCounting({ id, name }: Pick<OutsideSite, "id" | "name">) {
  const { i18n } = useTranslation();
  const queryClient = useQueryClient();
  const follow = useActionFollower();

  /** Its Action only says it in English. Read for itself: what is on the page may still be from before the end. */
  const tellEnd = async ({ id: actionId, error }: Pick<ActionEntry, "id" | "error">) => {
    const list = await outsideLogsApi.list(id).catch(() => undefined);
    const count = list?.counts.find((one) => one.id === actionId);
    const isKnown = count !== undefined && count.status !== "running";
    toast({
      title: name,
      description: isKnown ? describeOutsideLogCount(count, i18n.language as Language) : (error ?? undefined),
      tone: (isKnown ? count.status === "counted" : error === null) ? "success" : "error",
    });
  };

  return (action: ActionEntry): Promise<void> => {
    follow(action.id, { success: () => void tellEnd(action), failure: (ended) => void tellEnd(ended) });
    return refreshOutsideSites(queryClient);
  };
}
