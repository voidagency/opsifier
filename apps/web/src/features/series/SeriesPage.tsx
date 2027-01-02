import {
  pointName,
  type SeriesDetail,
  type SeriesFlaw,
  type SeriesRow,
  seriesCell,
  seriesCellText,
  seriesChecks,
  seriesCsv,
  seriesEffectWord,
  seriesFlaws,
  seriesMarkdown,
  seriesOutcomeWord,
  seriesRest,
  seriesRestText,
  seriesStanding,
  seriesSummary,
  whyOf,
} from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { Check, Copy, Download, Play, RotateCcw, ScrollText, Square, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { downloadCsv, fileNameFor } from "../../lib/download";
import { formatDateTime, formatDuration } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  Badge,
  Button,
  buttonClass,
  ConfirmDialog,
  CopyButton,
  ErrorState,
  Lamp,
  Skeleton,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  toast,
  useCopy,
  useDocumentTitle,
} from "../../ui";
import { useActionLog } from "../services/LiveAction";
import { dropSeries, isAtWork, recipeQuery, seriesApi, seriesQuery, takeSeries, useLiveSeries } from "./api";
import { rowLamps, seriesLamps, useSeriesWords } from "./words";

const fileNameOf = ({ name, createdAt }: SeriesDetail): string => fileNameFor([name, createdAt.slice(0, 10)]);

/** What can be done with a series, as it stands. */
function Buttons({ detail }: { detail: SeriesDetail }) {
  const { t } = useTranslation(["series", "common"]);
  const { language, page } = useSeriesWords();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { copied, copy } = useCopy(seriesMarkdown(detail, language, page));
  const { openLog, logDialog } = useActionLog();
  const [forgetting, setForgetting] = useState(false);
  const { id, name, actionId, rows } = detail;
  const isLeft = rows.some(({ state }) => state === "stopped" || state === "undone");
  const ask = async (call: () => Promise<SeriesDetail>) => {
    try {
      await takeSeries(queryClient, await call());
    } catch (error) {
      toast.error(errorMessage(error, t));
    }
  };
  return (
    <div className="flex flex-wrap gap-2">
      {isAtWork(detail) ? (
        <Button
          icon={<Square aria-hidden="true" className="size-4" />}
          onClick={() => ask(() => seriesApi.stop(id))}
        >
          {t("stop")}
        </Button>
      ) : (
        <>
          {isLeft && (
            <Button
              variant="primary"
              icon={<Play aria-hidden="true" className="size-4" />}
              onClick={() => ask(() => seriesApi.resume(id))}
            >
              {t("resume")}
            </Button>
          )}
          <Link to="/settings/series/$series/again" params={{ series: id }} className={buttonClass()}>
            <RotateCcw aria-hidden="true" className="size-4" />
            {t("again")}
          </Link>
        </>
      )}
      <Button
        icon={
          copied ? (
            <Check aria-hidden="true" className="size-4 text-ok" />
          ) : (
            <Copy aria-hidden="true" className="size-4" />
          )
        }
        tooltip={t("markdownHint")}
        onClick={copy}
      >
        {t(copied ? "copied" : "markdown")}
      </Button>
      <Button
        icon={<Download aria-hidden="true" className="size-4" />}
        tooltip={t("csvHint")}
        onClick={() => downloadCsv(fileNameOf(detail), seriesCsv(detail, language, page))}
      >
        {t("csv")}
      </Button>
      {actionId !== null && (
        <Button icon={<ScrollText aria-hidden="true" className="size-4" />} onClick={() => openLog(actionId)}>
          {t("log")}
        </Button>
      )}
      {!isAtWork(detail) && (
        <Button icon={<Trash2 aria-hidden="true" className="size-4" />} onClick={() => setForgetting(true)}>
          {t("forget.label")}
        </Button>
      )}
      <ConfirmDialog
        open={forgetting}
        onOpenChange={setForgetting}
        title={t("forget.title", { name })}
        description={t("forget.description")}
        confirmLabel={t("forget.label")}
        onConfirm={async () => {
          await seriesApi.forget(id);
          await navigate({ to: "/settings/series" });
          await dropSeries(queryClient, id);
        }}
      />
      {logDialog}
    </div>
  );
}

function Head({ detail }: { detail: SeriesDetail }) {
  const { t, i18n } = useTranslation("series");
  const { language } = useSeriesWords();
  const { name, ticket, on, state, askedBy, createdAt, finishedAt } = detail;
  const said = [
    ...(ticket === null ? [] : [t("ticket", { ticket })]),
    t(`on.${on}`),
    t("asked", { when: formatDateTime(createdAt, i18n.language), who: askedBy }),
    ...(finishedAt === null ? [] : [t("took", { time: formatDuration(createdAt, finishedAt) })]),
  ];
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <div className="flex min-w-0 items-start gap-3">
        <Lamp state={seriesLamps[state]} size="lg" decorative />
        <div className="min-w-0">
          <h2 className="text-lg font-medium wrap-anywhere">{name}</h2>
          <p className="text-sm">
            {t(`states.${state}`)}
            <span className="text-muted"> · {seriesSummary(detail, language)}</span>
          </p>
          <p className="mt-1 text-xs text-muted wrap-anywhere">{said.join(" · ")}</p>
        </div>
      </div>
      <Buttons detail={detail} />
    </div>
  );
}

function ProjectRow({ row, checks }: { row: SeriesRow; checks: readonly string[] }) {
  const { t } = useTranslation("series");
  const { language } = useSeriesWords();
  const { project, state, copy, error } = row;
  return (
    <TR>
      <TD className="min-w-32 py-2">
        <Link
          to="/projects/$project"
          params={{ project }}
          className="font-mono text-xs wrap-anywhere hover:underline"
        >
          {project}
        </Link>
        {copy !== null && (
          <span className="block text-xs text-muted">
            {t("copy")}{" "}
            <Link to="/projects/$project" params={{ project: copy }} className="font-mono hover:underline">
              {copy}
            </Link>
          </span>
        )}
      </TD>
      <TD className="min-w-32 py-2 text-xs">
        <Lamp state={rowLamps[state]} label={seriesStanding(row, language)} showLabel />
        {error !== null && <span className="mt-0.5 block text-muted wrap-anywhere">{error}</span>}
      </TD>
      {checks.map((check) => {
        const cell = seriesCell(row, check);
        const last = cell.after ?? cell.before;
        return (
          <TD
            key={check}
            className={
              last?.outcome === "failed"
                ? "py-2 text-xs whitespace-nowrap text-bad"
                : "py-2 text-xs whitespace-nowrap"
            }
          >
            <span className="tabular-nums">{seriesCellText(cell, language)}</span>
            {last !== null && last.of > 0 && (
              <span className="sr-only"> {seriesOutcomeWord(last.outcome, language)}</span>
            )}
          </TD>
        );
      })}
    </TR>
  );
}

function Results({ detail }: { detail: SeriesDetail }) {
  const { t } = useTranslation("series");
  const checks = seriesChecks(detail);
  return (
    <section className="grid grid-cols-[minmax(0,1fr)] gap-2" aria-label={t("results")}>
      <Table>
        <THead>
          <TR>
            <TH>{t("list.project")}</TH>
            <TH>{t("list.result")}</TH>
            {checks.map((check) => (
              <TH key={check}>
                <span className="block max-w-48 truncate" title={check}>
                  {check}
                </span>
              </TH>
            ))}
          </TR>
        </THead>
        <TBody>
          {detail.rows.map((row) => (
            <ProjectRow key={row.project} row={row} checks={checks} />
          ))}
        </TBody>
      </Table>
      <p className="text-xs text-muted">
        {t(detail.recipe.change.length > 0 ? "legend.change" : "legend.one")}
      </p>
    </section>
  );
}

/** What does not hold, project by project. */
function Flaws({ detail }: { detail: SeriesDetail }) {
  const { t } = useTranslation("series");
  const { language, page } = useSeriesWords();
  const byProject = new Map<string, SeriesFlaw[]>();
  for (const flaw of seriesFlaws(detail)) {
    byProject.set(flaw.project, [...(byProject.get(flaw.project) ?? []), flaw]);
  }
  const rest = seriesRest(detail);
  if (byProject.size === 0) {
    return null;
  }
  return (
    <section className="grid grid-cols-[minmax(0,1fr)] gap-3" aria-label={t("flaws")}>
      <h3 className="font-medium">{t("flaws")}</h3>
      {[...byProject].map(([project, flaws]) => (
        <div key={project} className="grid grid-cols-[minmax(0,1fr)] gap-1">
          <h4 className="font-mono text-xs">{project}</h4>
          <ul className="border-t">
            {flaws.map(({ check, point, effect }, index) => {
              const why = whyOf(point, language, page);
              return (
                <li
                  // Two points of a check can have the same name.
                  // biome-ignore lint/suspicious/noArrayIndexKey: they are never moved
                  key={`${check} ${point.name} ${index}`}
                  className="flex gap-2.5 border-b py-2 text-sm"
                >
                  <Lamp
                    state={rowLamps[point.outcome]}
                    label={seriesOutcomeWord(point.outcome, language)}
                    still
                    className="mt-1 self-start"
                  />
                  <div className="min-w-0">
                    <p className="flex flex-wrap items-center gap-x-2">
                      <span className="wrap-anywhere">
                        {pointName(point, language)}
                        {point.name !== check && <span className="text-muted"> · {check}</span>}
                      </span>
                      {effect !== null && (
                        <Badge tone={effect === "broken" ? "bad" : "neutral"}>
                          {seriesEffectWord(effect, language)}
                        </Badge>
                      )}
                    </p>
                    {why !== null && <p className="text-xs text-muted wrap-anywhere">{why}</p>}
                  </div>
                </li>
              );
            })}
            {rest
              .filter((one) => one.project === project)
              .map((one) => (
                <li key={one.check} className="border-b py-2 text-sm text-muted wrap-anywhere">
                  {one.check} · {seriesRestText(one, language)}
                </li>
              ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

/** The recipe, for whoever wants to know what was looked at. */
function Recipe({ id }: { id: string }) {
  const { t } = useTranslation(["series", "common"]);
  const [open, setOpen] = useState(false);
  const { data, isError, error } = useQuery({ ...recipeQuery(id), enabled: open });
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-sm font-medium">{t("recipe.label")}</summary>
      {data !== undefined ? (
        <div className="relative mt-2">
          <pre className="max-h-[60vh] overflow-auto rounded-sm border bg-raised p-3 pr-10 font-mono text-xs">
            {data}
          </pre>
          <CopyButton value={data} label={t("recipe.copy")} className="absolute top-2 right-2" />
        </div>
      ) : isError ? (
        <p className="mt-2 text-sm text-bad">{errorMessage(error, t)}</p>
      ) : (
        <Skeleton className="mt-2 h-40" />
      )}
    </details>
  );
}

function One({ id }: { id: string }) {
  const { t } = useTranslation(["series", "common"]);
  const { data, isError, error, refetch } = useQuery(seriesQuery(id));
  useLiveSeries();
  useDocumentTitle(data?.name ?? t("title"));
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6 px-4 py-6 md:px-6 lg:px-8">
      {data !== undefined ? (
        <>
          <Head detail={data} />
          <Results detail={data} />
          <Flaws detail={data} />
          <Recipe id={id} />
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

/** One series: a row for each project, a column for each check, and what doesn't hold below. */
export function SeriesPage() {
  const { series } = useParams({ strict: false }) as { series: string };
  return <One key={series} id={series} />;
}
