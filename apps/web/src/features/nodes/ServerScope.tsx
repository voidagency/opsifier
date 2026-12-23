import { MAIN_NODE } from "@opsifier/contract";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn";
import { Lamp, Select, stateFromNode } from "../../ui";
import { chooseNode, useServerNode } from "./chosen";
import { useServers } from "./servers";

/** Which server a page about a single one shows. Not there on a panel with its own server alone. */
export function ServerScope({ className }: { className?: string }) {
  const { t } = useTranslation("nodes");
  const servers = useServers();
  const shown = useServerNode() ?? MAIN_NODE;
  if (servers.length === 0) {
    return null;
  }
  const status = servers.find(({ key }) => key === shown)?.node?.status ?? "connected";
  return (
    <div className={cn("flex flex-wrap items-center gap-x-3 gap-y-1.5", className)}>
      <span className="text-sm text-muted">{t("scope.label")}</span>
      <Select
        size="sm"
        className="w-auto min-w-44"
        aria-label={t("scope.label")}
        value={shown}
        onValueChange={chooseNode}
        options={servers.map(({ key, name }) => ({ value: key, label: name }))}
      />
      {status !== "connected" && (
        <Lamp state={stateFromNode(status)} showLabel label={t(`status.${status}`)} />
      )}
    </div>
  );
}
