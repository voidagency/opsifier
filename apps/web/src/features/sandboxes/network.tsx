import type { ProjectSummary } from "@opsifier/contract";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Badge, Switch, Tooltip } from "../../ui";

/** Whether what runs in a project reaches the outside: asked when it is made, and never again. */
export function ClosedNetworkSwitch({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (closed: boolean) => void;
}) {
  const { t } = useTranslation("sandboxes");
  return (
    <Switch
      label={t("network.label")}
      hint={t("network.hint")}
      checked={checked}
      onCheckedChange={onChange}
    />
  );
}

function Explained({ hint, className, children }: { hint: string; className?: string; children: ReactNode }) {
  return (
    <Tooltip content={hint}>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the keyboard has to reach the explanation */}
      <span tabIndex={0} className={className}>
        <Badge>{children}</Badge>
      </span>
    </Tooltip>
  );
}

/** Says that a project is a sandbox, or only that its network is closed. Nothing at all for any other. */
export function SandboxBadge({
  project,
  className,
}: {
  project: Pick<ProjectSummary, "closedNetwork" | "sandboxOf"> | undefined;
  className?: string;
}) {
  const { t } = useTranslation("sandboxes");
  if (project?.sandboxOf !== undefined) {
    return (
      <Explained hint={t("badge.sandboxHint")} className={className}>
        {t("badge.sandbox", { model: project.sandboxOf })}
      </Explained>
    );
  }
  return project?.closedNetwork === true ? (
    <Explained hint={t("badge.closedHint")} className={className}>
      {t("network.label")}
    </Explained>
  ) : null;
}
