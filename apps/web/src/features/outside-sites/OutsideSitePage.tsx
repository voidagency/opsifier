import type { OutsideReading, OutsideSite, OutsideState } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { ExternalLink, Pencil, ScanSearch, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  Button,
  buttonClass,
  EmptyState,
  ErrorState,
  FormBanner,
  Lamp,
  Skeleton,
  useDocumentTitle,
} from "../../ui";
import { VersionsSection } from "../outside-deliveries/VersionsSection";
import { HandoversSection } from "../outside-handovers/HandoversSection";
import { LogsSection } from "../outside-logs/LogsSection";
import { outsideSiteQuery, useLiveOutsideSites, useOutsideHistory } from "./api";
import { Fact, Facts } from "./Facts";
import { RemoveSiteDialog } from "./RemoveSiteDialog";
import { lamps, stateOf, useBusyReason, useCounts, useSentence } from "./states";
import { useReadSite } from "./useReadSite";

/** What somebody has to look at comes first. */
const ORDER = ["broken", "unmeasured", "held"] as const satisfies readonly OutsideState[];

function Head({ site }: { site: OutsideSite }) {
  const { t } = useTranslation("outside-sites");
  const navigate = useNavigate();
  const counts = useCounts();
  const busy = useBusyReason();
  const read = useReadSite();
  const [removing, setRemoving] = useState(false);
  const { id, name, host, atWork, last } = site;
  const state = stateOf(site);
  const kept = atWork === null ? undefined : t("atWork");
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-4">
      <div className="flex min-w-0 items-start gap-3">
        <Lamp state={lamps[state]} size="lg" decorative />
        <div className="min-w-0">
          <h2 className="text-lg font-medium wrap-anywhere">{name}</h2>
          <a
            href={`https://${host}`}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex max-w-full items-center gap-1.5 font-mono text-sm wrap-anywhere text-muted underline-offset-2 hover:text-ink hover:underline"
          >
            {host}
            <ExternalLink aria-hidden="true" className="size-3.5 shrink-0" />
          </a>
          <p className="mt-1 text-sm">
            {t(`states.${state}`)}
            {last !== null && <span className="text-muted"> · {counts(last)}</span>}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          icon={<ScanSearch aria-hidden="true" className="size-4" />}
          disabledReason={busy(site)}
          onClick={() => read(site)}
        >
          {t("read.label")}
        </Button>
        {kept === undefined ? (
          <Link
            to="/settings/outside-sites/$site/edit"
            params={{ site: id }}
            className={buttonClass("secondary")}
          >
            <Pencil aria-hidden="true" className="size-4" />
            {t("change.label")}
          </Link>
        ) : (
          <Button icon={<Pencil aria-hidden="true" className="size-4" />} disabledReason={kept}>
            {t("change.label")}
          </Button>
        )}
        <Button
          icon={<Trash2 aria-hidden="true" className="size-4" />}
          disabledReason={kept}
          onClick={() => setRemoving(true)}
        >
          {t("remove.label")}
        </Button>
      </div>
      <RemoveSiteDialog
        site={removing ? site : null}
        onClose={() => setRemoving(false)}
        onRemoved={() => navigate({ to: "/settings/outside-sites" })}
      />
    </div>
  );
}

function HowItIsRead({ site }: { site: OutsideSite }) {
  const { t, i18n } = useTranslation("outside-sites");
  const { last, nextAt, schedule, witness, notify, project, reference } = site;
  return (
    <Facts>
      <Fact label={t("facts.last")}>
        {last === null ? t("states.never") : formatDateTime(last.at, i18n.language)}
      </Fact>
      <Fact label={t("facts.next")}>
        {nextAt === null ? t("facts.onDemand") : formatDateTime(nextAt, i18n.language)}
      </Fact>
      {schedule !== null && (
        <Fact label={t("facts.schedule")}>
          <span className="font-mono">{schedule}</span>
        </Fact>
      )}
      <Fact label={t("facts.witness")}>
        <span className="font-mono">{witness}</span>
      </Fact>
      <Fact label={t("facts.notify")}>{t(notify ? "facts.told" : "facts.untold")}</Fact>
      {project !== null && (
        <Fact label={t("facts.project")}>
          <Link to="/projects/$project" params={{ project }} className="font-mono hover:underline">
            {project}
          </Link>
        </Fact>
      )}
      {reference !== null && <Fact label={t("facts.reference")}>{reference}</Fact>}
    </Facts>
  );
}

/** What the last reading found, one sentence for each thing that is expected. */
function Findings({ findings }: Pick<OutsideReading, "findings">) {
  const { t, i18n } = useTranslation("outside-sites");
  const sentence = useSentence();
  const groups = ORDER.map((state) => ({
    state,
    found: findings.filter((finding) => finding.state === state),
  }));
  return groups
    .filter(({ found }) => found.length > 0)
    .map(({ state, found }) => (
      <section key={state} className="grid grid-cols-1 gap-2" aria-label={t(`states.${state}`)}>
        <h3 className="flex items-center gap-2 font-medium">
          <Lamp state={lamps[state]} decorative still />
          {t(`states.${state}`)}
          <span className="font-mono text-sm font-normal text-muted tabular-nums">{found.length}</span>
        </h3>
        <ul className="border-t">
          {found.map((finding) => (
            <li
              key={finding.key}
              className="grid grid-cols-1 gap-x-6 gap-y-0.5 border-b py-2 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-baseline"
            >
              <span className="text-sm wrap-anywhere">{sentence(finding)}</span>
              <span className="text-xs text-muted">
                {t("since", { when: formatDateTime(finding.since, i18n.language) })}
              </span>
            </li>
          ))}
        </ul>
      </section>
    ));
}

/** One line of the history: readings one after the other that found the same. */
function Period({ reading, isFirst }: { reading: OutsideReading; isFirst: boolean }) {
  const { t, i18n } = useTranslation("outside-sites");
  const sentence = useSentence();
  const { at, until, times, verdict, findings } = reading;
  const changed = findings.filter((finding) => finding.changed);
  const [from, to] = [at, until].map((moment) => formatDateTime(moment, i18n.language));
  return (
    <li className="grid grid-cols-1 gap-x-6 gap-y-1 border-b py-2.5 last:border-b-0 lg:grid-cols-[minmax(0,1fr)_auto]">
      <div className="grid min-w-0 justify-items-start gap-1 text-sm">
        <Lamp state={lamps[verdict]} label={t(`states.${verdict}`)} showLabel still />
        {changed.length > 0 ? (
          <ul className="grid gap-0.5">
            {changed.map((finding) => (
              <li key={finding.key} className="wrap-anywhere">
                {sentence(finding)}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-muted">{t(isFirst ? "history.first" : "history.same")}</p>
        )}
      </div>
      <p className="text-xs text-muted lg:text-right">
        {times === 1 ? from : t("history.period", { from, to })}
        <span className="block">{t("history.times", { count: times })}</span>
      </p>
    </li>
  );
}

/** What was found of a site: how it stands, then how it came to that. */
function Found({ site }: { site: OutsideSite }) {
  const { t } = useTranslation(["outside-sites", "common"]);
  const { last, changedAt } = site;
  const { data, isError, error, refetch, hasNextPage, isFetchingNextPage, fetchNextPage } =
    useOutsideHistory(site);
  const readings = last === null ? [] : data?.pages.flatMap((page) => page.readings);
  if (readings === undefined) {
    return isError ? (
      <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
    ) : (
      <Skeleton className="h-40" />
    );
  }
  const [newest] = readings;
  if (last === null || newest === undefined) {
    return (
      <EmptyState
        illustration="no-activity"
        title={t("unknown.title")}
        description={t("unknown.description")}
      />
    );
  }
  return (
    <>
      {Date.parse(changedAt) > Date.parse(last.at) && <FormBanner tone="info">{t("changed")}</FormBanner>}
      <Findings findings={newest.findings} />
      <section className="grid grid-cols-1 gap-2" aria-label={t("history.title")}>
        <h3 className="font-medium">{t("history.title")}</h3>
        <ol className="border-y">
          {readings.map((reading, index) => (
            <Period
              key={reading.id}
              reading={reading}
              isFirst={!hasNextPage && index === readings.length - 1}
            />
          ))}
        </ol>
        {hasNextPage && (
          <div>
            <Button pending={isFetchingNextPage} onClick={() => fetchNextPage()}>
              {t("history.more")}
            </Button>
          </div>
        )}
      </section>
    </>
  );
}

function Site({ id }: { id: string }) {
  const { t } = useTranslation(["outside-sites", "common"]);
  const { data, isError, error, refetch } = useQuery(outsideSiteQuery(id));
  useLiveOutsideSites();
  useDocumentTitle(data?.name ?? t("title"));
  return (
    <div className="grid max-w-[1100px] grid-cols-[minmax(0,1fr)] gap-6 px-4 py-6 md:px-6 lg:px-8">
      {data !== undefined ? (
        <>
          <Head site={data} />
          <HowItIsRead site={data} />
          <VersionsSection site={data} />
          <HandoversSection site={data} />
          <LogsSection site={data} />
          <Found site={data} />
        </>
      ) : isError ? (
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      ) : (
        <>
          <Skeleton className="h-16" />
          <Skeleton className="h-40" />
        </>
      )}
    </div>
  );
}

/** One site that runs elsewhere: what is not as expected of it first, and what was found before. */
export function OutsideSitePage() {
  const { site } = useParams({ strict: false }) as { site: string };
  // What is open on the page of one site is not on that of another.
  return <Site key={site} id={site} />;
}
