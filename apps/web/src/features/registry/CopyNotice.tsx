import { REGISTRY_COPY_KEPT_DAYS, type RegistryOverview } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { EmptyState, FormBanner, Skeleton } from "../../ui";
import { useServiceParams } from "../services/api";
import { registryQuery } from "./api";
import { nameIn } from "./copies-values";

const LINK = "underline decoration-off underline-offset-4 hover:decoration-current";

const pages = {
  accesses: "/projects/$project/registry/$service/accesses",
  cleanup: "/projects/$project/registry/$service/cleanup",
  domains: "/projects/$project/registry/$service/domains",
} as const;

type Original = NonNullable<RegistryOverview["copyOf"]>;

/** Says of a copy what it is, on the first page people see of it. */
export function CopyNotice({ copyOf }: { copyOf: Original }) {
  const { t } = useTranslation("registry");
  const { project, service } = useServiceParams();
  return (
    <FormBanner tone="info" title={t("copies.notice.title", { original: nameIn(project, copyOf) })}>
      {t("copies.notice.what")}{" "}
      <Link to="/projects/$project/registry/$service/copies" params={{ project, service }} className={LINK}>
        {t("copies.notice.open")}
      </Link>
    </FormBanner>
  );
}

/** A tab that a copy has nothing of its own in: it leads to that of the registry it copies. */
export function UnlessCopy({ part, children }: { part: keyof typeof pages; children: ReactNode }) {
  const { t } = useTranslation("registry");
  const { project, service } = useServiceParams();
  const { data, isPending } = useQuery(registryQuery(project, service));
  if (isPending) {
    return (
      <div className="px-4 py-6 md:px-6 lg:px-8">
        <Skeleton className="h-32 max-w-[1100px]" />
      </div>
    );
  }
  const copyOf = data?.copyOf ?? null;
  if (copyOf === null) {
    return children;
  }
  const original = nameIn(project, copyOf);
  return (
    <div className="px-4 py-6 md:px-6 lg:px-8">
      <EmptyState
        illustration="no-services"
        title={t(`copies.notice.${part}.title`)}
        description={t(`copies.notice.${part}.description`, { original, days: REGISTRY_COPY_KEPT_DAYS })}
        action={
          <Link
            to={pages[part]}
            params={copyOf}
            className="inline-flex h-8 items-center rounded-sm border border-off px-3 text-sm font-medium hover:bg-wash"
          >
            {t(`copies.notice.${part}.open`, { original })}
          </Link>
        }
      />
    </div>
  );
}
