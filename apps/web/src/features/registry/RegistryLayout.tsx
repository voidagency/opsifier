import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { FormBanner, RetentionSummary } from "../../ui";
import { useServiceParams } from "../services/api";
import { ReadyMadeLayout } from "../services/ReadyMadeLayout";
import { copiesQuery } from "./api";
import { nameIn } from "./copies-values";

/** What a deletion takes, and what it leaves on the other servers that have the same images. */
function DestroyEffects() {
  const { t } = useTranslation("registry");
  const { project, service } = useServiceParams();
  const { data } = useQuery(copiesQuery(project, service));
  const isCopy = data?.role === "copy";
  const copies = data === undefined || isCopy ? 0 : data.copies.length + data.hidden;
  return (
    <div className="grid gap-3">
      <RetentionSummary
        removed={
          isCopy
            ? t("destroy.removedCopy", { original: nameIn(project, data.original) })
            : t("destroy.removed")
        }
        kept={t("destroy.kept")}
      />
      {copies > 0 && <FormBanner tone="info">{t("destroy.copies", { count: copies })}</FormBanner>}
    </div>
  );
}

export const RegistryLayout = () => <ReadyMadeLayout words="registry" destroyed={<DestroyEffects />} />;
