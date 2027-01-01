import type { ActionEntry, OutsideSite } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import { toast } from "../../ui";
import { refreshOutsideSites } from "../outside-sites/api";
import { useActionFollower } from "../services/ActionFollower";
import { outsideDeliveriesApi } from "./api";
import { useDeliverySentence } from "./states";

/** What is asked of the program of a site, and how it ended, told once where it was asked. */
export function useAsked({ id, name }: Pick<OutsideSite, "id" | "name">) {
  const { t } = useTranslation(["outside-deliveries", "common"]);
  const queryClient = useQueryClient();
  const follow = useActionFollower();
  const sentence = useDeliverySentence();
  // Read for themselves: what is on the page may still be from before the end.
  const readAgain = () => outsideDeliveriesApi.list(id).catch(() => undefined);

  /** Its Action only says it in English, and an Action that failed is often a version that is back in its place. */
  const tellEnd = async ({ id: actionId, error }: Pick<ActionEntry, "id" | "error">) => {
    const delivery = (await readAgain())?.deliveries.find((one) => one.id === actionId);
    if (delivery === undefined || delivery.status === "running") {
      toast({ title: name, description: error ?? undefined, tone: error === null ? "success" : "error" });
      return;
    }
    const { status, reason } = delivery;
    const tone = status === "delivered" ? "success" : reason === "same_version" ? "neutral" : "error";
    toast({ title: name, description: sentence(delivery), tone });
  };

  const tellVersion = async () => {
    const version = (await readAgain())?.program?.version;
    if (version != null) {
      toast.success(t("ask.done", { name, version }));
    }
  };

  return {
    /** For a version that is being put there, or brought back. */
    followDelivery: (action: ActionEntry): Promise<void> => {
      follow(action.id, { success: () => void tellEnd(action), failure: (ended) => void tellEnd(ended) });
      return refreshOutsideSites(queryClient);
    },
    askVersion: async (): Promise<void> => {
      try {
        const action = await outsideDeliveriesApi.askVersion(id);
        follow(action.id, {
          success: () => void tellVersion(),
          failure: ({ error }) => toast.error(t("ask.failed", { name }), error ?? undefined),
        });
      } catch (failure) {
        toast.error(t("ask.failed", { name }), errorMessage(failure, t));
      }
      await refreshOutsideSites(queryClient);
    },
  };
}
