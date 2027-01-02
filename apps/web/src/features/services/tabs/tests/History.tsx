import { KEPT_TEST_RUNS, readyCheckName, type TestRun } from "@opsifier/contract";
import { ScrollText } from "lucide-react";
import { useTranslation } from "react-i18next";
import { formatDateTime, formatElapsed, formatRelativeTime } from "../../../../lib/format";
import { Badge, Button, SectionIntro, Table, TBody, TD, TH, THead, TR } from "../../../../ui";
import { useReadyLanguage } from "./ReadyResults";
import { Counts, RunStatus } from "./status";

/** The runs that are kept, the newest first. */
export function History({
  runs,
  shownId,
  onShow,
  onLog,
}: {
  runs: readonly TestRun[];
  shownId: string | null;
  onShow: (run: TestRun) => void;
  onLog: (actionId: string) => Promise<void>;
}) {
  const { t, i18n } = useTranslation("service-tests");
  const language = useReadyLanguage();
  return (
    <section className="grid grid-cols-1 gap-4">
      <SectionIntro
        pictogram="activity"
        title={t("history.title")}
        description={t("history.description", { count: KEPT_TEST_RUNS })}
      />
      <Table className="min-w-[640px]">
        <THead>
          <TR>
            <TH>{t("history.columns.when")}</TH>
            <TH>{t("history.columns.what")}</TH>
            <TH>{t("history.columns.result")}</TH>
            <TH>{t("history.columns.duration")}</TH>
            <TH className="text-right">
              <span className="sr-only">{t("history.columns.actions")}</span>
            </TH>
          </TR>
        </THead>
        <TBody>
          {runs.map((run) => (
            <TR key={run.id}>
              <TD>
                <span title={formatDateTime(run.startedAt, i18n.language)}>
                  {formatRelativeTime(run.startedAt, i18n.language)}
                </span>
              </TD>
              <TD>
                {run.check === null ? t(`history.${run.kind}`) : readyCheckName(run.check, language)}
                {run.folder !== null && run.folder !== "." && (
                  <span className="ml-1.5 font-mono text-xs text-muted">{run.folder}</span>
                )}
              </TD>
              <TD>
                <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
                  <RunStatus run={run} />
                  {run.kind === "suite" && run.check === null && <Counts counts={run.counts} />}
                  {run.warnings > 0 && (
                    <span className="text-muted">{t("counts.warnings", { count: run.warnings })}</span>
                  )}
                </span>
              </TD>
              <TD className="whitespace-nowrap tabular-nums">
                {formatElapsed(run.durationMs, i18n.language)}
              </TD>
              <TD className="text-right">
                <span className="inline-flex items-center justify-end gap-2">
                  {run.id === shownId ? (
                    <Badge tone="accent">{t("history.shown")}</Badge>
                  ) : (
                    <Button size="sm" variant="ghost" onClick={() => onShow(run)}>
                      {t("history.show")}
                    </Button>
                  )}
                  <Button
                    size="icon-sm"
                    aria-label={t("run.log")}
                    tooltip={t("run.log")}
                    disabledReason={run.actionId === null ? t("history.noLog") : undefined}
                    onClick={() => (run.actionId === null ? undefined : onLog(run.actionId))}
                  >
                    <ScrollText aria-hidden="true" className="size-3.5" />
                  </Button>
                </span>
              </TD>
            </TR>
          ))}
        </TBody>
      </Table>
    </section>
  );
}
