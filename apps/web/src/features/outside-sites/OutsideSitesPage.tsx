import type { OutsideSite } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Pencil, Plus, ScanSearch, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime, formatRelativeTime, NO_VALUE } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  Button,
  buttonClass,
  countStates,
  EmptyState,
  ErrorState,
  HealthSummary,
  Lamp,
  MonoValue,
  SectionIntro,
  Skeleton,
  Table,
  TBody,
  TD,
  TH,
  THead,
  Tooltip,
  TR,
  type VisualState,
} from "../../ui";
import { formatUntil } from "../project-expiry/api";
import { outsideSitesQuery, useLiveOutsideSites } from "./api";
import { RemoveSiteDialog } from "./RemoveSiteDialog";
import { inOrder, lamps, stateOf, useBusyReason, useCounts } from "./states";
import { useReadSite } from "./useReadSite";

function AddLink() {
  const { t } = useTranslation("outside-sites");
  return (
    <Link to="/settings/outside-sites/new" className={buttonClass("primary")}>
      <Plus aria-hidden="true" className="size-4" />
      {t("add")}
    </Link>
  );
}

function SiteRow({
  site,
  onRead,
  onRemove,
}: {
  site: OutsideSite;
  onRead: () => Promise<void>;
  onRemove: () => void;
}) {
  const { t, i18n } = useTranslation("outside-sites");
  const counts = useCounts();
  const busy = useBusyReason();
  const { id, name, host, project, reference, atWork, last, nextAt } = site;
  const state = stateOf(site);
  const kept = atWork === null ? undefined : t("atWork");
  return (
    <TR>
      <TD className="min-w-36 py-2">
        <div className="flex items-start gap-2.5">
          <Lamp state={lamps[state]} label={t(`states.${state}`)} className="mt-1" />
          <div className="grid min-w-0">
            <Link
              to="/settings/outside-sites/$site"
              params={{ site: id }}
              className="font-medium wrap-anywhere hover:underline"
            >
              {name}
            </Link>
            <MonoValue value={host} className="text-xs text-muted wrap-anywhere" />
          </div>
        </div>
      </TD>
      <TD className="min-w-40 text-xs">{last === null ? t("states.never") : counts(last)}</TD>
      <TD className="text-xs whitespace-nowrap text-muted">
        {last === null ? (
          NO_VALUE
        ) : (
          <span title={formatDateTime(last.at, i18n.language)}>
            {formatRelativeTime(last.at, i18n.language)}
          </span>
        )}
      </TD>
      <TD className="text-xs whitespace-nowrap text-muted">
        {nextAt === null ? (
          t("facts.onDemand")
        ) : (
          <span title={formatDateTime(nextAt, i18n.language)}>
            {/* Sites are read one after the other: one whose time has passed waits for those before it. */}
            {Date.parse(nextAt) <= Date.now() ? t("list.due") : formatUntil(nextAt, i18n.language)}
          </span>
        )}
      </TD>
      <TD className="text-xs">
        {(project !== null || reference !== null) && (
          <div className="min-w-28">
            {project !== null && (
              <Link
                to="/projects/$project"
                params={{ project }}
                className="font-mono wrap-anywhere hover:underline"
              >
                {project}
              </Link>
            )}
            {reference !== null && <p className="text-muted wrap-anywhere">{reference}</p>}
          </div>
        )}
      </TD>
      <TD className="text-right whitespace-nowrap">
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t("read.one", { name })}
          tooltip={t("read.label")}
          disabledReason={busy(site)}
          onClick={onRead}
        >
          <ScanSearch aria-hidden="true" className="size-4" />
        </Button>
        {kept === undefined ? (
          <Tooltip content={t("change.label")}>
            <Link
              to="/settings/outside-sites/$site/edit"
              params={{ site: id }}
              aria-label={t("change.one", { name })}
              className={buttonClass("ghost", "icon-sm")}
            >
              <Pencil aria-hidden="true" className="size-4" />
            </Link>
          </Tooltip>
        ) : (
          <Button size="icon-sm" variant="ghost" aria-label={t("change.one", { name })} disabledReason={kept}>
            <Pencil aria-hidden="true" className="size-4" />
          </Button>
        )}
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t("remove.one", { name })}
          tooltip={t("remove.label")}
          disabledReason={kept}
          onClick={onRemove}
        >
          <Trash2 aria-hidden="true" className="size-4" />
        </Button>
      </TD>
    </TR>
  );
}

function Sites({ sites }: { sites: readonly OutsideSite[] }) {
  const { t } = useTranslation("outside-sites");
  const [filter, setFilter] = useState<VisualState | null>(null);
  const [removing, setRemoving] = useState<OutsideSite | null>(null);
  const read = useReadSite();
  const lampOf = (site: OutsideSite) => lamps[stateOf(site)];
  const shown = inOrder(sites).filter((site) => filter === null || lampOf(site) === filter);
  return (
    <>
      <HealthSummary
        counts={countStates(sites.map(lampOf))}
        selected={filter}
        onSelect={setFilter}
        stateLabels={{
          failed: t("list.broken"),
          unknown: t("states.unmeasured"),
          progress: t("list.busy"),
          running: t("states.held"),
          stopped: t("states.never"),
        }}
      />
      {shown.length === 0 ? (
        <p className="text-sm text-muted">{t("list.none")}</p>
      ) : (
        <Table>
          <THead>
            <TR>
              <TH>{t("list.site")}</TH>
              <TH>{t("list.found")}</TH>
              {["last", "next"].map((name) => (
                <TH key={name}>
                  {/* These take two lines rather than push the actions out of sight. */}
                  <span className="whitespace-normal">{t(`facts.${name}`)}</span>
                </TH>
              ))}
              <TH>{t("list.about")}</TH>
              <TH>
                <span className="sr-only">{t("list.edits")}</span>
              </TH>
            </TR>
          </THead>
          <TBody>
            {shown.map((site) => (
              <SiteRow
                key={site.id}
                site={site}
                onRead={() => read(site)}
                onRemove={() => setRemoving(site)}
              />
            ))}
          </TBody>
        </Table>
      )}
      <RemoveSiteDialog site={removing} onClose={() => setRemoving(null)} />
    </>
  );
}

/** The sites that run on somebody else's server, and whether each is as it should be. */
export function OutsideSitesPage() {
  const { t } = useTranslation(["outside-sites", "common"]);
  const { data, isError, error, refetch } = useQuery(outsideSitesQuery);
  useLiveOutsideSites();
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-5 px-4 py-6 md:px-6 lg:px-8">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <SectionIntro pictogram="domain" title={t("title")} description={t("description")} />
        {data !== undefined && data.sites.length > 0 && (
          <div className="flex flex-wrap gap-2">
            <Link to="/settings/outside-sites/handovers" className={buttonClass("secondary")}>
              {t("handovers")}
            </Link>
            <AddLink />
          </div>
        )}
      </div>
      {data === undefined ? (
        isError ? (
          <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
        ) : (
          <Skeleton className="h-40" />
        )
      ) : data.sites.length === 0 ? (
        <EmptyState
          illustration="no-domains"
          title={t("empty.title")}
          description={
            <>
              {t("empty.description")} {t("empty.agreed")}
            </>
          }
          action={<AddLink />}
        />
      ) : (
        <Sites sites={data.sites} />
      )}
    </div>
  );
}
