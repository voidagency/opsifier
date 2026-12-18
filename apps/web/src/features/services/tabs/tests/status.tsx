import type { TestCounts, TestRun, TestRunDetail, TestStatus } from "@opsifier/contract";
import { useTranslation } from "react-i18next";
import { Lamp, type VisualState } from "../../../../ui";

/** A test's outcome in the interface's own signs, each with its colour and its shape. */
export const TEST_STATES: Record<TestStatus, VisualState> = {
  failed: "failed",
  flaky: "degraded",
  passed: "running",
  skipped: "stopped",
};

/** In reading order: what is wrong first. */
export const TEST_ORDER: readonly TestStatus[] = ["failed", "flaky", "passed", "skipped"];

/** A suite's counts in one line, leaving out the outcomes no test had. */
export function Counts({ counts }: { counts: TestCounts }) {
  const { t } = useTranslation("service-tests");
  const present = TEST_ORDER.filter((status) => counts[status] > 0);
  if (present.length === 0) {
    return <span className="text-muted">{t("counts.none")}</span>;
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
      {present.map((status) => (
        <span key={status} className="inline-flex items-center gap-1.5 tabular-nums">
          <Lamp state={TEST_STATES[status]} size="xs" still decorative />
          {t(`counts.${status}`, { count: counts[status] })}
        </span>
      ))}
    </span>
  );
}

/** How a run ended, as a lamp and a word. Warnings failed nothing, and are still worth a look. */
export function RunStatus({ run }: { run: Pick<TestRun, "status" | "warnings"> }) {
  const { t } = useTranslation("service-tests");
  const state: VisualState = run.status === "failed" ? "failed" : run.warnings > 0 ? "degraded" : "running";
  return <Lamp state={state} size="md" still label={t(`status.${run.status}`)} showLabel />;
}

/** The paths a check opened, and those that did not pass. A page is opened on two screens. */
export function pagesIn({ tests }: Pick<TestRunDetail, "tests">): { all: string[]; failed: string[] } {
  const paths = (found: typeof tests) => [...new Set(found.map(({ title }) => title))];
  return { all: paths(tests), failed: paths(tests.filter(({ status }) => status === "failed")) };
}
