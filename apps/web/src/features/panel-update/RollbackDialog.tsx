import { type ActionEntry, type PanelUpdateStatus, panelRollbackConfirm } from "@opsifier/contract";
import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "../../ui";
import { useNodes } from "../nodes/chosen";
import { rollbackUpdate } from "./api";
import { useDateTime } from "./date";

/** Goes back to the version before, on the panel's own server or on one of its nodes. */
export function RollbackDialog({
  status,
  node,
  open,
  onOpenChange,
  onStarted,
}: {
  status: PanelUpdateStatus;
  node: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onStarted: (action: ActionEntry, target: string) => void;
}) {
  const { t } = useTranslation("panel-update");
  const formatDate = useDateTime();
  const nodes = useNodes();
  if (status.rollback === null) {
    return null;
  }
  const { version, restoresData, savedAt } = status.rollback;
  const what = node === null ? "rollback" : "rollback.node";
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t(`${what}.title`, { version, node })}
      description={t(`${what}.${restoresData ? "descriptionData" : "description"}`, {
        at: formatDate(savedAt),
        node,
      })}
      confirmLabel={t("rollback.confirm")}
      confirmText={panelRollbackConfirm}
      onConfirm={async () => {
        onStarted(await rollbackUpdate(node, { confirm: panelRollbackConfirm }), version);
      }}
    >
      {node === null && nodes.length > 0 && (
        <p className="text-sm text-muted">{t("rollback.nodes", { count: nodes.length })}</p>
      )}
    </ConfirmDialog>
  );
}
