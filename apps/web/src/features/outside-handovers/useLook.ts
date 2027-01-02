import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import { toast } from "../../ui";
import { refreshOutsideSites } from "../outside-sites/api";
import { useActionFollower } from "../services/ActionFollower";
import { outsideHandoversApi } from "./api";

/** Has one site looked at for what it was handed, or all of them, and says when that is over. */
export function useLook(): (site: string | null) => Promise<void> {
  const { t } = useTranslation(["outside-handovers", "common"]);
  const queryClient = useQueryClient();
  const follow = useActionFollower();
  return async (site) => {
    try {
      const { id } = await outsideHandoversApi.look(site);
      follow(id, {
        success: () => toast.success(t("look.done")),
        failure: ({ error }) => toast.error(t("look.failed"), error ?? undefined),
      });
    } catch (failure) {
      toast.error(t("look.failed"), errorMessage(failure, t));
    }
    await refreshOutsideSites(queryClient);
  };
}
