import type { OutsideProgramState, OutsideSite } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ListChecks } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import { Button, buttonClass, ErrorState } from "../../ui";
import { siteDeliveriesQuery } from "../outside-deliveries/api";
import { useAskingReason } from "../outside-deliveries/states";
import { siteLogCountsQuery } from "./api";
import { CountDialog } from "./CountDialog";
import { Counts } from "./Counts";
import { useCounting } from "./useCounting";

/** For a program that puts versions online and was never told how to read the log. */
function NotYet({ site }: { site: OutsideSite }) {
  const { t } = useTranslation("outside-logs");
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 text-sm">
      <p className="text-muted">{t("notYet.text")}</p>
      <Link
        to="/settings/outside-sites/$site/program"
        params={{ site: site.id }}
        className={buttonClass("secondary", "sm")}
      >
        {t("notYet.setUp")}
      </Link>
    </div>
  );
}

function CountButton({ site, program }: { site: OutsideSite; program: OutsideProgramState }) {
  const { t } = useTranslation("outside-logs");
  const [counting, setCounting] = useState(false);
  const reason = useAskingReason()(site, program);
  const onStarted = useCounting(site);
  return (
    <>
      <Button
        variant={program.delivers ? "secondary" : "primary"}
        icon={<ListChecks aria-hidden="true" className="size-4" />}
        disabledReason={reason}
        onClick={() => setCounting(true)}
      >
        {t("count.label")}
      </Button>
      {counting && <CountDialog site={site} onClose={() => setCounting(false)} onStarted={onStarted} />}
    </>
  );
}

/** What the access log of a site says of some days, for those whose program reads it. */
export function LogsSection({ site }: { site: OutsideSite }) {
  const { t } = useTranslation(["outside-logs", "common"]);
  const isAtWork = site.atWork !== null;
  // The reading that shows the versions: it goes on asking how the program stands, and one is enough.
  const program = useQuery(siteDeliveriesQuery(site.id, isAtWork)).data?.program;
  const { data, isError, error, refetch } = useQuery(siteLogCountsQuery(site.id, isAtWork));
  if (program === undefined || data === undefined) {
    return isError ? <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} /> : null;
  }
  const { counts } = data;
  const isCounting = program?.counts === true;
  if (!isCounting && counts.length === 0) {
    // Of a site without any program, that there is none is said already.
    return program === null ? null : <NotYet site={site} />;
  }
  return (
    <section aria-label={t("title")} className="grid grid-cols-1 gap-4">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1 basis-72">
          <h3 className="font-medium">{t("title")}</h3>
          <p className="text-xs text-muted">{t("about")}</p>
        </div>
        {isCounting && <CountButton site={site} program={program} />}
      </div>
      {counts.length > 0 ? (
        <Counts site={site} counts={counts} />
      ) : (
        <p className="text-sm text-muted">{t("empty")}</p>
      )}
    </section>
  );
}
