import type { OutsideHandover, OutsideSite } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { PackageCheck, ScanSearch } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import { Button, buttonClass, ErrorState, Lamp } from "../../ui";
import { useBusyReason } from "../outside-sites/states";
import { siteHandoversQuery } from "./api";
import { formatDay, lampOf, useStanding } from "./states";
import { useLook } from "./useLook";

/** As many as say how things have been going. The others are there on demand. */
const SHOWN = 5;

function HandoverRow({ site, one }: { site: string; one: OutsideHandover }) {
  const { t, i18n } = useTranslation("outside-handovers");
  const standing = useStanding();
  const { id, version, reference, handedAt, late } = one;
  return (
    <li className="grid grid-cols-1 gap-x-6 gap-y-1 border-b py-2.5 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
      <div className="flex min-w-0 items-start gap-2.5">
        <Lamp state={lampOf(one)} decorative still className="mt-0.5" />
        <div className="min-w-0 text-sm">
          <p className="wrap-anywhere">
            {standing(one)}
            {late && <span className="font-medium"> {t("late")}</span>}
          </p>
          <p className="text-xs text-muted wrap-anywhere">
            {handedAt === null
              ? t("list.draft")
              : t("list.handed", { when: formatDay(handedAt, i18n.language) })}
            {reference !== null && ` · ${reference}`}
          </p>
        </div>
      </div>
      <Link
        to="/settings/outside-sites/$site/handovers/$handover"
        params={{ site, handover: id }}
        className={buttonClass("secondary", "sm")}
        aria-label={t("list.openOne", { version })}
      >
        {t("list.open")}
      </Link>
    </li>
  );
}

/** The versions of a site that somebody else installs, and whether each is online. */
export function HandoversSection({ site }: { site: OutsideSite }) {
  const { t } = useTranslation(["outside-handovers", "common"]);
  const { data, isError, error, refetch } = useQuery(siteHandoversQuery(site.id));
  const [isWhole, setWhole] = useState(false);
  const look = useLook();
  const busy = useBusyReason()(site);
  if (data === undefined) {
    return isError ? <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} /> : null;
  }
  const { handovers } = data;
  const shown = isWhole ? handovers : handovers.slice(0, SHOWN);
  const hidden = handovers.length - shown.length;
  return (
    <section aria-label={t("title")} className="grid grid-cols-1 gap-4">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1 basis-72">
          <h3 className="font-medium">{t("title")}</h3>
          <p className="text-xs text-muted">{t("about")}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {handovers.some(({ handedAt }) => handedAt !== null) && (
            <Button
              icon={<ScanSearch aria-hidden="true" className="size-4" />}
              disabledReason={busy}
              onClick={() => look(site.id)}
            >
              {t("look.label")}
            </Button>
          )}
          <Link
            to="/settings/outside-sites/$site/handovers/new"
            params={{ site: site.id }}
            className={buttonClass("secondary")}
          >
            <PackageCheck aria-hidden="true" className="size-4" />
            {t("prepare")}
          </Link>
        </div>
      </div>
      {handovers.length > 0 && (
        <ul className="border-y">
          {shown.map((one) => (
            <HandoverRow key={one.id} site={site.id} one={one} />
          ))}
        </ul>
      )}
      {hidden > 0 && (
        <div>
          <Button size="sm" onClick={() => setWhole(true)}>
            {t("list.more", { count: hidden })}
          </Button>
        </div>
      )}
    </section>
  );
}
