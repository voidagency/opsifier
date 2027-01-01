import {
  addAnswers,
  codesOf,
  describeOutsideLogCount,
  type OutsideAnswers,
  type OutsideLogCount,
  type OutsideLogNumbers,
  type OutsideSite,
  outsideLogCsv,
  outsideLogDate,
  outsideLogDoubts,
  outsideLogLimits,
  outsideLogNumber,
  outsideLogPeriod,
} from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Download, ScrollText, Square } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Language } from "../../i18n";
import { downloadCsv, fileNameFor } from "../../lib/download";
import { formatDateTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import { Button, Lamp, Table, TBody, TD, TH, THead, TR, toast, type VisualState } from "../../ui";
import { actionsApi } from "../activity/api";
import { refreshOutsideSites } from "../outside-sites/api";
import { useActionLog } from "../services/LiveAction";

const fileNameOf = (site: string, { from, until, dates }: OutsideLogCount): string => {
  const [first, last] = dates === null ? [from, until] : [dates.first, dates.last];
  return fileNameFor(first === last ? [site, first] : [site, first, last]);
};

/** As many as say what was looked for lately. The others are there on demand. */
const SHOWN = 3;

function useLanguage(): Language {
  const { i18n } = useTranslation();
  return i18n.language as Language;
}

/** Numbers under their name, and what the rows are in the first column. */
function Numbers({
  label,
  columns,
  rows,
}: {
  label: string;
  columns: readonly [string, ...string[]];
  /** Null where nothing says how many: it is no zero. */
  rows: ReadonlyArray<{ name: string; isMachine: boolean; numbers: ReadonlyArray<number | null> }>;
}) {
  const language = useLanguage();
  const [first, ...others] = columns;
  return (
    <div className="grid grid-cols-1 gap-1">
      <h4 className="text-xs text-muted">{label}</h4>
      <Table aria-label={label}>
        <THead>
          <TR>
            <TH>{first}</TH>
            {others.map((column) => (
              <TH key={column} numeric>
                {column}
              </TH>
            ))}
          </TR>
        </THead>
        <TBody>
          {rows.map(({ name, isMachine, numbers }) => (
            <TR key={name}>
              <TD mono={isMachine} className="h-8 min-w-40 py-1 wrap-anywhere">
                {name}
              </TD>
              {numbers.map((value, index) => (
                <TD key={others[index]} numeric className={value ? "h-8 py-1" : "h-8 py-1 text-muted"}>
                  {value === null ? "–" : outsideLogNumber(value, language)}
                </TD>
              ))}
            </TR>
          ))}
        </TBody>
      </Table>
    </div>
  );
}

/** What there is to see of a count besides its sentence: nothing, for one day in which all was found. */
const hasMore = ({ days, paths, missing }: OutsideLogNumbers): boolean =>
  days.length > 1 || paths.length > 0 || missing.length > 0;

function AllNumbers({ numbers: { days, paths, missing, others } }: { numbers: OutsideLogNumbers }) {
  const { t } = useTranslation("outside-logs");
  const language = useLanguage();
  const byCode = (
    label: string,
    first: string,
    isMachine: boolean,
    rows: readonly [string, OutsideAnswers | null][],
  ) => {
    const codes = codesOf(rows.map(([, answers]) => answers ?? {}));
    return (
      <Numbers
        label={label}
        columns={[first, ...codes]}
        rows={rows.map(([name, answers]) => ({
          name,
          isMachine,
          numbers: codes.map((code) => (answers === null ? null : (answers[code] ?? 0))),
        }))}
      />
    );
  };
  return (
    <div className="grid grid-cols-1 gap-4 pt-1">
      {days.length > 1 &&
        byCode(
          t("numbers.days"),
          t("numbers.day"),
          false,
          days.map(({ date, seen, answers }) => [
            outsideLogDate(date, language),
            seen === 0 ? null : answers,
          ]),
        )}
      {paths.length > 0 &&
        byCode(
          t("numbers.addresses"),
          t("numbers.address"),
          true,
          paths.map(({ path, days: each }) => [path, addAnswers(each)]),
        )}
      {missing.length > 0 && (
        <Numbers
          label={t("numbers.missing")}
          columns={[t("numbers.address"), t("numbers.times")]}
          rows={[
            ...missing.map(({ path, count }) => ({ name: path, isMachine: true, numbers: [count] })),
            ...(others === 0 ? [] : [{ name: t("numbers.others"), isMachine: false, numbers: [others] }]),
          ]}
        />
      )}
    </div>
  );
}

const lampOf = ({ status }: OutsideLogCount, isDoubtful: boolean): VisualState =>
  status === "running" ? "progress" : status === "failed" ? "failed" : isDoubtful ? "degraded" : "running";

/** Gives it up. Nothing changes over there, and it can be asked for again: there is nothing to confirm. */
function StopButton({ id }: { id: string }) {
  const { t } = useTranslation(["outside-logs", "common"]);
  const queryClient = useQueryClient();
  const [stopping, setStopping] = useState(false);
  const stop = async () => {
    setStopping(true);
    try {
      await actionsApi.cancel(id);
    } catch (failure) {
      setStopping(false);
      toast.error(t("stop.failed"), errorMessage(failure, t));
    }
    await refreshOutsideSites(queryClient);
  };
  return (
    <Button
      size="sm"
      icon={<Square aria-hidden="true" className="size-3.5" />}
      pending={stopping}
      onClick={stop}
    >
      {t("stop.label")}
    </Button>
  );
}

function Count({
  site,
  count,
  isOpen: isOpenAtFirst,
  children,
}: {
  site: OutsideSite;
  count: OutsideLogCount;
  /** Whether its numbers are there without being asked for. */
  isOpen: boolean;
  children: ReactNode;
}) {
  const { t, i18n } = useTranslation("outside-logs");
  const language = useLanguage();
  const numbersId = useId();
  const [asked, setAsked] = useState<boolean | null>(null);
  const isOpen = asked ?? isOpenAtFirst;
  const { status, numbers, askedBy, at, note, timeZone } = count;
  const period = outsideLogPeriod(count, language);
  const [limits, doubts] = [outsideLogLimits(count, language), outsideLogDoubts(count, language)];
  const shown = numbers !== null && hasMore(numbers) ? numbers : null;
  return (
    <li className="grid grid-cols-1 gap-2 border-b py-3">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2.5">
        <div className="grid min-w-0 flex-1 basis-72 justify-items-start gap-1">
          <Lamp
            state={lampOf(count, doubts.length > 0)}
            label={t(`status.${status === "counted" && doubts.length > 0 ? "doubtful" : status}`)}
            showLabel
          />
          <p className="text-sm font-medium">
            {period} <span className="text-xs font-normal text-muted">{timeZone}</span>
          </p>
          <p className="text-sm wrap-anywhere">{describeOutsideLogCount(count, language)}</p>
          {status === "running" && <p className="text-xs text-muted">{t("waiting")}</p>}
          {limits.map((limit) => (
            <p key={limit} className="text-xs text-muted">
              {limit}
            </p>
          ))}
          {doubts.length > 0 && (
            <ul className="grid gap-0.5 border-l pl-3 text-sm">
              {doubts.map((doubt) => (
                <li key={doubt}>{doubt}</li>
              ))}
            </ul>
          )}
          <p className="text-xs wrap-anywhere text-muted">
            {t("list.by", { who: askedBy, when: formatDateTime(at, i18n.language) })}
            {note !== null && ` · ${note}`}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {shown !== null && (
            <Button
              size="sm"
              icon={
                isOpen ? (
                  <ChevronDown aria-hidden="true" className="size-3.5" />
                ) : (
                  <ChevronRight aria-hidden="true" className="size-3.5" />
                )
              }
              aria-expanded={isOpen}
              aria-controls={numbersId}
              onClick={() => setAsked(!isOpen)}
            >
              {t("numbers.label")}
            </Button>
          )}
          {numbers !== null && (
            <Button
              size="sm"
              icon={<Download aria-hidden="true" className="size-3.5" />}
              tooltip={t("csvHint")}
              onClick={() => downloadCsv(fileNameOf(site.name, count), outsideLogCsv(count))}
            >
              {t("csv")}
            </Button>
          )}
          {children}
        </div>
      </div>
      {shown !== null && (
        <div id={numbersId} hidden={!isOpen}>
          {isOpen && <AllNumbers numbers={shown} />}
        </div>
      )}
    </li>
  );
}

/** What was counted of the log of a site, the newest first. */
export function Counts({ site, counts }: { site: OutsideSite; counts: readonly OutsideLogCount[] }) {
  const { t } = useTranslation(["outside-logs", "activity"]);
  const [all, setAll] = useState(false);
  const { openLog, logDialog } = useActionLog();
  const shown = all ? counts : counts.slice(0, SHOWN);
  const others = counts.length - shown.length;
  const newest = counts.find(({ numbers }) => numbers !== null);
  return (
    <div className="grid grid-cols-1 justify-items-start gap-3">
      <ol aria-label={t("list.label")} className="w-full border-t">
        {shown.map((count) => (
          <Count key={count.id} site={site} count={count} isOpen={count === newest}>
            {count.status === "running" && <StopButton id={count.id} />}
            <Button
              size="sm"
              variant="ghost"
              icon={<ScrollText aria-hidden="true" className="size-3.5" />}
              onClick={() => openLog(count.id)}
            >
              {t("activity:view")}
            </Button>
          </Count>
        ))}
      </ol>
      {others > 0 && (
        <Button size="sm" onClick={() => setAll(true)}>
          {t("list.more", { count: others })}
        </Button>
      )}
      {logDialog}
    </div>
  );
}
