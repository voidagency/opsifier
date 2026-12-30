import type { ImageBuild } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import { toast } from "../../ui";
import { imagesApi, imagesKey } from "./api";

type Which = Pick<ImageBuild, "projectName" | "imageName" | "number">;

/** Stops a build or does it again, from wherever it is shown. */
export function useBuildCalls() {
  const { t } = useTranslation(["images", "common"]);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const refresh = () => queryClient.invalidateQueries({ queryKey: imagesKey });

  return {
    refresh,
    cancel: async ({ projectName, imageName, number }: Which) => {
      try {
        const { status } = await imagesApi.cancel(projectName, imageName, number);
        toast.success(t(status === "running" ? "cancel.stopping" : "cancel.done", { number }));
      } catch (failure) {
        toast.error(t("cancel.failed", { number }), errorMessage(failure, t));
      }
      await refresh();
    },
    again: async ({ projectName, imageName, number }: Which) => {
      try {
        const build = await imagesApi.again(projectName, imageName, number);
        await refresh();
        await navigate({
          to: "/images/$project/$image/builds/$number",
          params: { project: projectName, image: imageName, number: String(build.number) },
        });
      } catch (failure) {
        toast.error(t("again.failed", { number }), errorMessage(failure, t));
      }
    },
  };
}
