import type { OutsideSite } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ConfirmDialog, toast } from "../../ui";
import { forgetOutsideSite, outsideSitesApi } from "./api";

/** Asks before the panel stops looking at a site and forgets what it found there. */
export function RemoveSiteDialog({
  site,
  onClose,
  onRemoved,
}: {
  /** The one to remove. Null while there is none. */
  site: OutsideSite | null;
  onClose: () => void;
  /** Leaves its page, before that has nothing left to show. */
  onRemoved?: () => Promise<void>;
}) {
  const { t } = useTranslation("outside-sites");
  const queryClient = useQueryClient();
  const remove = async () => {
    if (site === null) {
      return;
    }
    const { id, name } = site;
    await outsideSitesApi.remove(id);
    await onRemoved?.();
    await forgetOutsideSite(queryClient, id);
    toast.success(t("remove.done", { name }));
  };
  return (
    <ConfirmDialog
      open={site !== null}
      onOpenChange={(open) => !open && onClose()}
      title={t("remove.title", { name: site?.name ?? "" })}
      description={t("remove.hint")}
      confirmLabel={t("remove.label")}
      onConfirm={remove}
    >
      <p className="text-sm text-muted">{t("remove.program")}</p>
    </ConfirmDialog>
  );
}
