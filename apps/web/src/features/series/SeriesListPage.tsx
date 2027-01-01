import { type Series, seriesSummary } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { formatDateTime, formatRelativeTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  buttonClass,
  EmptyState,
  ErrorState,
  Lamp,
  SectionIntro,
  Skeleton,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
} from "../../ui";
import { allSeriesQuery, useLiveSeries } from "./api";
import { seriesLamps, useSeriesWords } from "./words";

function NewLink() {
  const { t } = useTranslation("series");
  return (
    <Link to="/settings/series/new" className={buttonClass("primary")}>
      <Plus aria-hidden="true" className="size-4" />
      {t("new")}
    </Link>
  );
}

function SeriesLine({ series }: { series: Series }) {
  const { t, i18n } = useTranslation("series");
  const { language } = useSeriesWords();
  const { id, name, ticket, on, state, askedBy, createdAt } = series;
  return (
    <TR>
      <TD className="min-w-44 py-2">
        <div className="flex items-start gap-2.5">
          <Lamp state={seriesLamps[state]} label={t(`states.${state}`)} className="mt-1" />
          <div className="grid min-w-0">
            <Link
              to="/settings/series/$series"
              params={{ series: id }}
              className="font-medium wrap-anywhere hover:underline"
            >
              {name}
            </Link>
            {ticket !== null && (
              <span className="text-xs text-muted wrap-anywhere">{t("ticket", { ticket })}</span>
            )}
          </div>
        </div>
      </TD>
      <TD className="min-w-52 py-2 text-xs">
        {seriesSummary(series, language)}
        {on === "services" && <span className="block text-muted">{t("on.services")}</span>}
      </TD>
      <TD className="min-w-44 py-2 text-xs text-muted">
        <span className="whitespace-nowrap" title={formatDateTime(createdAt, i18n.language)}>
          {formatRelativeTime(createdAt, i18n.language)}
        </span>
        <span className="block wrap-anywhere">{askedBy}</span>
      </TD>
    </TR>
  );
}

/** The same checks on several projects: each time it was done, the newest first. */
export function SeriesListPage() {
  const { t } = useTranslation(["series", "common"]);
  const { data, isError, error, refetch } = useQuery(allSeriesQuery);
  useLiveSeries();
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-5 px-4 py-6 md:px-6 lg:px-8">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <SectionIntro pictogram="test" title={t("title")} description={t("description")} />
        {data !== undefined && data.series.length > 0 && <NewLink />}
      </div>
      {data === undefined ? (
        isError ? (
          <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
        ) : (
          <Skeleton className="h-40" />
        )
      ) : data.series.length === 0 ? (
        <EmptyState
          illustration="no-activity"
          title={t("empty.title")}
          description={t("empty.description")}
          action={<NewLink />}
        />
      ) : (
        <Table>
          <THead>
            <TR>
              <TH>{t("list.series")}</TH>
              <TH>{t("list.found")}</TH>
              <TH>{t("list.asked")}</TH>
            </TR>
          </THead>
          <TBody>
            {data.series.map((series) => (
              <SeriesLine key={series.id} series={series} />
            ))}
          </TBody>
        </Table>
      )}
    </div>
  );
}
