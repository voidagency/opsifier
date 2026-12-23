import { useTranslation } from "react-i18next";
import { Button } from "../../ui";
import { chooseNode } from "./chosen";
import { useServerName } from "./servers";

/** What a list narrowed to one server leaves out, so that nothing of it looks lost. */
export function MoreOnOthers({ count }: { count: number }) {
  const { t } = useTranslation("nodes");
  if (count === 0) {
    return null;
  }
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3">
      <p className="text-sm text-muted">{t("filtered.others", { count })}</p>
      <Button size="sm" onClick={() => chooseNode(null)}>
        {t("filtered.showAll")}
      </Button>
    </div>
  );
}

/** A list that is empty because it is narrowed to one server, and the way out of it. */
export function NothingOnNode({ node }: { node: string }) {
  const { t } = useTranslation("nodes");
  const nameOf = useServerName();
  return (
    <div className="flex flex-wrap items-center gap-3">
      <p className="text-sm text-muted">{t("filtered.nothing", { node: nameOf(node) })}</p>
      <Button size="sm" onClick={() => chooseNode(null)}>
        {t("filtered.showAll")}
      </Button>
    </div>
  );
}
