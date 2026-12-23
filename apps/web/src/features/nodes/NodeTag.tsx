import { useTranslation } from "react-i18next";
import { formatRelativeTime } from "../../lib/format";
import { Badge, Lamp, Tooltip } from "../../ui";
import { useNodes } from "./chosen";
import { useServerName } from "./servers";

/** The server something is on, on a panel that has several. Says so when what is shown is not from now. */
export function NodeTag({
  node,
  staleSince = null,
}: {
  node: string | null | undefined;
  staleSince?: string | null | undefined;
}) {
  const { t, i18n } = useTranslation("nodes");
  const several = useNodes().length > 0;
  const nameOf = useServerName();
  if (!several && (node ?? null) === null) {
    return null;
  }
  const name = nameOf(node);
  if (staleSince === null) {
    return (
      <Badge mono={node != null} className="max-w-40">
        <span className="truncate" title={t("tag.on", { node: name })}>
          {node ?? (name === t("main") ? t("mainTag") : name)}
        </span>
      </Badge>
    );
  }
  const said = t("tag.stale", { node: name, when: formatRelativeTime(staleSince, i18n.language) });
  return (
    <Tooltip content={said}>
      <button type="button" className="inline-flex cursor-default items-center gap-1.5 rounded-sm text-xs">
        <Lamp state="unknown" size="xs" still label={said} />
        <span className="max-w-32 truncate font-mono">{name}</span>
      </button>
    </Tooltip>
  );
}
