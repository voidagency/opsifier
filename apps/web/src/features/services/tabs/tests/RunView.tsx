import {
  foundPoints,
  readyCheckName,
  readyTotals,
  type TestNote,
  type TestRunDetail,
} from "@opsifier/contract";
import { Download, ScrollText } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { formatBytes, formatDateTime, formatElapsed } from "../../../../lib/format";
import { Button, buttonClass, FormBanner, MonoValue } from "../../../../ui";
import { useServiceParams } from "../../api";
import { useServiceNode } from "../../detail";
import { reportUrl } from "./api";
import { PageResults } from "./PageResults";
import { ReadyResults, useReadyLanguage } from "./ReadyResults";
import { ErrorTexts, SuiteResults } from "./SuiteResults";
import { Counts, pagesIn, RunStatus } from "./status";

/** What was tested and with what. */
function RunFacts({ run }: { run: TestRunDetail }) {
  const { t, i18n } = useTranslation("service-tests");
  const facts: Array<{ key: string; label: string; value: ReactNode }> = [
    { key: "when", label: t("facts.when"), value: formatDateTime(run.startedAt, i18n.language) },
    { key: "duration", label: t("facts.duration"), value: formatElapsed(run.durationMs, i18n.language) },
    { key: "address", label: t("facts.address"), value: <MonoValue value={run.address} truncate /> },
  ];
  if (run.folder !== null && run.check === null) {
    facts.push({
      key: "folder",
      label: t(run.sent ? "facts.sent" : "facts.folder"),
      value:
        run.folder === "." ? (
          t(run.sent ? "facts.sentRoot" : "facts.workspace")
        ) : (
          <MonoValue value={run.folder} truncate />
        ),
    });
  }
  facts.push({ key: "browser", label: t("facts.browser"), value: `Chromium, Playwright ${run.playwright}` });
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-3 lg:flex lg:flex-wrap lg:gap-x-10">
      {facts.map((fact) => (
        <div key={fact.key} className="min-w-0">
          <dt className="text-xs text-muted">{fact.label}</dt>
          <dd className="min-w-0">{fact.value}</dd>
        </div>
      ))}
    </dl>
  );
}

const noteTone = ({ code }: TestNote) => (code === "report-too-large" ? "info" : "warning");

/** What is true of the whole run, said once above its results. */
function RunNotes({ run }: { run: TestRunDetail }) {
  const { t } = useTranslation("service-tests");
  if (run.notes.length === 0 && !run.simulated) {
    return null;
  }
  return (
    <div className="grid grid-cols-1 gap-2">
      {run.simulated && <FormBanner tone="info">{t("notes.simulated")}</FormBanner>}
      {run.notes.map((note) => (
        <FormBanner key={`${note.code}:${note.detail}`} tone={noteTone(note)}>
          {t(`notes.${note.code}`, { detail: note.detail ?? "" })}
        </FormBanner>
      ))}
    </div>
  );
}

/** What a ready-made check amounts to. What could not be seen is said before what holds. */
function ReadyHeadline({ run }: { run: TestRunDetail }) {
  const { t } = useTranslation("service-tests");
  const { total, counts } = readyTotals(foundPoints(run.tests));
  const wrong = (["failed", "undone", "warned"] as const).filter((outcome) => counts[outcome] > 0);
  const parts =
    wrong.length > 0
      ? wrong.map((outcome) => t(`headline.points.${outcome}`, { count: counts[outcome] }))
      : [t("headline.points.passed", { count: counts.passed })];
  return <p className="text-sm">{total === 0 ? t("headline.stopped") : parts.join(" · ")}</p>;
}

function Headline({ run }: { run: TestRunDetail }) {
  const { t } = useTranslation("service-tests");
  if (run.check !== null) {
    return <ReadyHeadline run={run} />;
  }
  if (run.kind === "suite") {
    return <Counts counts={run.counts} />;
  }
  const { all, failed } = pagesIn(run);
  const words =
    failed.length > 0
      ? t("headline.failed", { count: failed.length, total: all.length })
      : run.errors.length > 0
        ? t("headline.stopped")
        : run.warnings > 0
          ? t("headline.warned", { count: run.warnings })
          : t("headline.passed", { count: all.length });
  return <p className="text-sm">{words}</p>;
}

/** One run in full: how it ended, what it ran against, and each page, point or test. */
export function RunView({ run, onLog }: { run: TestRunDetail; onLog: (actionId: string) => unknown }) {
  const { t } = useTranslation("service-tests");
  const { project, service } = useServiceParams();
  const node = useServiceNode(project, service);
  const { actionId } = run;
  const language = useReadyLanguage();
  const isSuite = run.kind === "suite" && run.check === null;
  const errorsTitle = t(isSuite ? "results.errors" : "results.stopped");
  const name = run.check === null ? t(`run.${run.kind}`) : readyCheckName(run.check, language);
  return (
    <section aria-label={name} className="grid grid-cols-1 gap-5">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <RunStatus run={run} />
          {run.check !== null && <h3 className="text-sm font-medium">{name}</h3>}
          <Headline run={run} />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {run.reportBytes !== null && (
            <a
              href={reportUrl(project, service, run.id)}
              download
              title={t("report.hint")}
              className={buttonClass("secondary", "sm")}
            >
              <Download aria-hidden="true" className="size-3.5" />
              {t("report.download", { size: formatBytes(run.reportBytes) })}
            </a>
          )}
          {actionId !== null && (
            <Button
              size="sm"
              icon={<ScrollText aria-hidden="true" className="size-3.5" />}
              onClick={() => onLog(actionId)}
            >
              {t("run.log")}
            </Button>
          )}
        </div>
      </div>
      <RunNotes run={run} />
      <RunFacts run={run} />
      {run.errors.length > 0 && (
        <section aria-label={errorsTitle} className="grid grid-cols-1 gap-2">
          <h3 className="text-sm font-medium">{errorsTitle}</h3>
          <ErrorTexts errors={run.errors} />
        </section>
      )}
      {run.check !== null ? (
        <ReadyResults run={run} />
      ) : isSuite ? (
        <SuiteResults run={run} />
      ) : (
        <PageResults run={run} node={node} />
      )}
    </section>
  );
}
