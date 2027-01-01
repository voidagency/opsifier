import type { OutsideSite } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import { toast } from "../../ui";
import { useActionFollower } from "../services/ActionFollower";
import { outsideSitesApi, refreshOutsideSites } from "./api";

/** Has a site read now, and says when that is over. What was found is on the page by then. */
export function useReadSite(): (site: Pick<OutsideSite, "id" | "name">) => Promise<void> {
  const { t } = useTranslation(["outside-sites", "common"]);
  const queryClient = useQueryClient();
  const follow = useActionFollower();
  return async ({ id, name }) => {
    try {
      const { id: actionId } = await outsideSitesApi.read(id);
      follow(actionId, {
        success: () => toast.success(t("read.done", { name })),
        failure: ({ error }) => toast.error(t("read.failed", { name }), error ?? undefined),
      });
    } catch (failure) {
      toast.error(t("read.failed", { name }), errorMessage(failure, t));
    }
    await refreshOutsideSites(queryClient);
  };
}
