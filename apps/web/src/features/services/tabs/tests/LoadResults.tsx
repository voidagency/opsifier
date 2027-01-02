import type { LoadCheck, LoadFailure, LoadStep } from "@opsifier/contract";
import { useTranslation } from "react-i18next";
import { formatBytes, formatDateTime, formatElapsed } from "../../../../lib/format";
import { Button, Table, TBody, TD, TH, THead, TR } from "../../../../ui";

const NONE = "–";

const SAID_REASONS = ["memory_limit", "server_memory", "unhealthy"] as const;
type SaidReason = (typeof SAID_REASONS)[number];
const reasonOf = ({ endReason }: LoadStep): SaidReason | "other" =>
  SAID_REASONS.find((reason) => reason === endReason) ?? "other";

/** What one measure found: how fast, what visitors saw of a copy that ended, and what to know before reading it. */
export function LoadResults({
  check,
  onLog,
}: {
  check: LoadCheck;
  onLog: (actionId: string) => Promise<void>;
}) {
  const { t, i18n } = useTranslation("service-tests");
  const { steps, stops, paths, notes } = check;
  const number = (value: number | null, maximumFractionDigits = 1) =>
    value === null ? NONE : new Intl.NumberFormat(i18n.language, { maximumFractionDigits }).format(value);
  const time = (value: number | null) => (value === null ? NONE : formatElapsed(value, i18n.language));
  const copies = (count: number) => t("load.count", { count });
  const failures = (list: readonly LoadFailure[]) =>
    list
      .map(({ what, count }) =>
        t("load.failure", {
          what: what === "timeout" || what === "cut" ? t(`load.failures.${what}`) : what,
          count,
        }),
      )
      .join(", ");

  const said = [
    ...(check.status === "failed" ? [t("load.unfinished")] : []),
    ...(check.simulated ? [t("load.simulated")] : []),
    ...(check.uncached ? [t("load.wasUncached")] : []),
    ...[...steps, ...stops]
      .filter(({ failed }) => failed > 0)
      .map((one) => t("load.instead", { copies: copies(one.copies), failures: failures(one.failures) })),
    ...steps
      .filter(({ ended }) => ended > 0)
      .map((step) =>
        t("load.ended", {
          copies: copies(step.copies),
          count: step.ended,
          reason: t(`load.reasons.${reasonOf(step)}`),
        }),
      ),
    ...notes.map((note) => t(`load.notes.${note}`)),
  ];

  return (
    <div className="grid grid-cols-1 gap-5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-sm">
        <p>
          {t("load.headline", {
            when: formatDateTime(check.startedAt, i18n.language),
            visitors: check.visitors,
            seconds: check.seconds,
          })}
        </p>
        <Button size="sm" variant="ghost" onClick={() => onLog(check.id)}>
          {t("run.log")}
        </Button>
      </div>

      {steps.length > 0 && (
        <Table className="min-w-[720px]" aria-label={t("load.title")}>
          <THead>
            <TR>
              <TH>{t("load.columns.copies")}</TH>
              <TH numeric>{t("load.columns.perSecond")}</TH>
              <TH numeric>{t("load.columns.half")}</TH>
              <TH numeric>{t("load.columns.most")}</TH>
              <TH numeric>{t("load.columns.nearlyAll")}</TH>
              <TH numeric>{t("load.columns.failed")}</TH>
              <TH numeric>{t("load.columns.memory")}</TH>
              <TH numeric>{t("load.columns.cores")}</TH>
            </TR>
          </THead>
          <TBody>
            {steps.map((step, index) => (
              // Two measures of one number of copies only differ by when they were made.
              // biome-ignore lint/suspicious/noArrayIndexKey: a finished measure never changes
              <TR key={index}>
                <TD>{copies(step.copies)}</TD>
                <TD numeric>{number(step.perSecond)}</TD>
                <TD numeric>{time(step.p50Ms)}</TD>
                <TD numeric>{time(step.p95Ms)}</TD>
                <TD numeric>{time(step.p99Ms)}</TD>
                <TD numeric className={step.failed > 0 ? "text-bad-strong" : undefined}>
                  {t("load.of", { failed: number(step.failed), total: number(step.requests) })}
                </TD>
                <TD numeric>{step.memoryBytes === null ? NONE : formatBytes(step.memoryBytes)}</TD>
                <TD numeric>{number(step.cores, 2)}</TD>
              </TR>
            ))}
          </TBody>
        </Table>
      )}

      {stops.length > 0 && (
        <div className="grid grid-cols-1 gap-2">
          <h3 className="text-sm font-medium">{t("load.stops")}</h3>
          <Table className="min-w-[480px]" aria-label={t("load.stops")}>
            <THead>
              <TR>
                <TH>{t("load.columns.copies")}</TH>
                <TH numeric>{t("load.columns.away")}</TH>
                <TH numeric>{t("load.columns.failed")}</TH>
                <TH numeric>{t("load.columns.back")}</TH>
              </TR>
            </THead>
            <TBody>
              {stops.map((stop) => (
                <TR key={stop.copies}>
                  <TD>{copies(stop.copies)}</TD>
                  <TD numeric>{stop.awayMs === 0 ? t("load.never") : time(stop.awayMs)}</TD>
                  <TD numeric className={stop.failed > 0 ? "text-bad-strong" : undefined}>
                    {t("load.of", { failed: number(stop.failed), total: number(stop.requests) })}
                  </TD>
                  <TD numeric>{stop.backMs === null ? t("load.notBack") : time(stop.backMs)}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      )}

      {paths.length > 1 && steps.length > 0 && (
        <div className="grid grid-cols-1 gap-2">
          <h3 className="text-sm font-medium">{t("load.byPage")}</h3>
          <Table aria-label={t("load.byPage")}>
            <THead>
              <TR>
                <TH>{t("load.columns.page")}</TH>
                {steps.map((step, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: a finished measure never changes
                  <TH key={index} numeric>
                    {copies(step.copies)}
                  </TH>
                ))}
              </TR>
            </THead>
            <TBody>
              {paths.map((path) => (
                <TR key={path}>
                  <TD mono className="[overflow-wrap:anywhere]">
                    {path}
                  </TD>
                  {steps.map((step, index) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: a finished measure never changes
                    <TD key={index} numeric>
                      {time(step.pages.find((page) => page.path === path)?.p95Ms ?? null)}
                    </TD>
                  ))}
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      )}

      {said.length > 0 && (
        <ul className="grid gap-1.5 text-sm text-muted">
          {said.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
