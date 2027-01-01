import type { OutsideProgramState, OutsideSite } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Rocket } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import { Button, buttonClass, ErrorState, FormBanner, Lamp, Skeleton } from "../../ui";
import { Fact, Facts } from "../outside-sites/Facts";
import { siteDeliveriesQuery } from "./api";
import { DeliverDialog } from "./DeliverDialog";
import { Deliveries } from "./Deliveries";
import { standingLamps, useAskingReason } from "./states";
import { useAsked } from "./useAsked";

/** Most sites are only looked at, and this is all that is said there of what a program could do besides. */
function NoProgram({ site }: { site: OutsideSite }) {
  const { t } = useTranslation("outside-deliveries");
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 text-sm">
      <p className="text-muted">{t("none.text")}</p>
      <Link
        to="/settings/outside-sites/$site/program"
        params={{ site: site.id }}
        className={buttonClass("secondary", "sm")}
      >
        {t("none.setUp")}
      </Link>
    </div>
  );
}

/** How the program of a site stands, what runs there, and what can be asked of it. */
function Program({
  site,
  program,
  asked,
}: {
  site: OutsideSite;
  program: OutsideProgramState;
  asked: ReturnType<typeof useAsked>;
}) {
  const { t, i18n } = useTranslation("outside-deliveries");
  const [delivering, setDelivering] = useState(false);
  const reason = useAskingReason()(site, program);
  const { standing, seenAt, version, versionAt, versions, delivers } = program;
  const when = (at: string) => formatDateTime(at, i18n.language);
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <h3 className="font-medium">{t(delivers ? "title" : "page.label")}</h3>
        <div className="flex flex-wrap gap-2">
          {delivers && (
            <>
              <Button
                variant="primary"
                icon={<Rocket aria-hidden="true" className="size-4" />}
                disabledReason={reason}
                onClick={() => setDelivering(true)}
              >
                {t("deliver.label")}
              </Button>
              <Button disabledReason={reason} onClick={asked.askVersion}>
                {t("ask.label")}
              </Button>
            </>
          )}
          <Link
            to="/settings/outside-sites/$site/program"
            params={{ site: site.id }}
            className={buttonClass("secondary")}
          >
            {t("page.label")}
          </Link>
        </div>
      </div>
      <Facts>
        <Fact label={t("facts.program")}>
          <Lamp state={standingLamps[standing]} label={t(`standing.${standing}.state`)} showLabel />
        </Fact>
        {delivers && (
          <>
            <Fact label={t("facts.version")}>
              {version === null ? (
                t("facts.unknown")
              ) : (
                <>
                  <span className="font-mono">{version}</span>
                  {versionAt !== null && (
                    <span className="block text-xs text-muted">
                      {t("facts.at", { when: when(versionAt) })}
                    </span>
                  )}
                </>
              )}
            </Fact>
            <Fact label={t("facts.versions")}>
              {versions === "*" ? t("facts.any") : <span className="font-mono">{versions}</span>}
            </Fact>
          </>
        )}
        <Fact label={t("facts.seen")}>{seenAt === null ? t("facts.never") : when(seenAt)}</Fact>
      </Facts>
      {standing !== "ready" && (
        <FormBanner tone={standingLamps[standing] === "stopped" ? "info" : "warning"}>
          {t(`standing.${standing}.todo`)}
        </FormBanner>
      )}
      {delivering && (
        <DeliverDialog
          site={site}
          versions={versions}
          onClose={() => setDelivering(false)}
          onStarted={asked.followDelivery}
        />
      )}
    </>
  );
}

/** The versions of a site that are put online from here, for the few sites that have a program for it. */
export function VersionsSection({ site }: { site: OutsideSite }) {
  const { t } = useTranslation(["outside-deliveries", "common"]);
  const { data, isError, error, refetch } = useQuery(siteDeliveriesQuery(site.id, site.atWork !== null));
  const asked = useAsked(site);
  if (data === undefined) {
    return isError ? (
      <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
    ) : (
      <Skeleton className="h-10" />
    );
  }
  const { program, deliveries } = data;
  return (
    <section
      aria-label={t(program?.delivers === false ? "page.label" : "title")}
      className="grid grid-cols-1 gap-4"
    >
      {program === null ? <NoProgram site={site} /> : <Program site={site} program={program} asked={asked} />}
      {deliveries.length > 0 ? (
        <Deliveries site={site} program={program} deliveries={deliveries} onStarted={asked.followDelivery} />
      ) : (
        program?.delivers && <p className="text-sm text-muted">{t("list.empty")}</p>
      )}
    </section>
  );
}
