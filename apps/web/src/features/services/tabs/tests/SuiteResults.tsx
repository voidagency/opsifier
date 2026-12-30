import type { TestEntry, TestRunDetail } from "@opsifier/contract";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatElapsed } from "../../../../lib/format";
import { Badge, Button, Lamp } from "../../../../ui";
import { useServiceParams } from "../../api";
import { testPicturePath } from "./api";
import { Picture } from "./Picture";
import { TEST_ORDER, TEST_STATES } from "./status";

/** Rows drawn at a time: a run describes up to 500 tests. */
const PAGE = 50;

/** What Playwright printed, in its own shape: a caret under a word only means something there. */
export function ErrorTexts({ errors }: { errors: readonly string[] }) {
  // The same words twice are two errors.
  const blocks = errors.map((text, index) => ({ key: `${index}`, text }));
  return blocks.map(({ key, text }) => (
    <pre
      key={key}
      className="max-h-72 overflow-auto rounded-sm border bg-wash p-3 font-mono text-xs leading-relaxed"
    >
      {text}
    </pre>
  ));
}

function TestRow({ run, test }: { run: string; test: TestEntry }) {
  const { t, i18n } = useTranslation("service-tests");
  const { project, service } = useServiceParams();
  const facts = [
    ...(test.file === null ? [] : [test.line === null ? test.file : `${test.file}:${test.line}`]),
    ...(test.durationMs === null ? [] : [formatElapsed(test.durationMs, i18n.language)]),
  ];
  return (
    <li className="grid grid-cols-1 gap-2 border-b py-2.5">
      <div className="flex items-start gap-2.5">
        <Lamp
          state={TEST_STATES[test.status]}
          still
          label={t(`tests.${test.status}`)}
          className="mt-1 self-start"
        />
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
            <span className="[overflow-wrap:anywhere]">{test.title}</span>
            {test.project !== "" && <Badge>{test.project}</Badge>}
          </p>
          <p className="text-xs text-muted">
            {facts.length > 0 && <span className="font-mono">{facts.join(" · ")}</span>}
            {test.status === "flaky" && (
              <>
                {facts.length > 0 && " · "}
                {t("tests.tries", { count: test.retries + 1 })}
              </>
            )}
          </p>
        </div>
      </div>
      {(test.errors.length > 0 || test.pictures.length > 0) && (
        <div className="grid grid-cols-1 gap-2 sm:pl-6">
          <ErrorTexts errors={test.errors} />
          {test.pictures.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {test.pictures.map((picture) => (
                <Picture
                  key={picture.file}
                  path={testPicturePath(project, service, run, picture.file)}
                  label={t("picture.test", { title: test.title })}
                  description={test.project === "" ? undefined : test.project}
                  className="h-28 w-44"
                />
              ))}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

/** Each test of a suite's run, those that failed first. */
export function SuiteResults({ run }: { run: TestRunDetail }) {
  const { t } = useTranslation("service-tests");
  const [shown, setShown] = useState(PAGE);
  // A suite can hold two tests of one name, or run one several times.
  const numbered = run.tests.map((test, index) => ({ key: `${index}`, test }));
  const tests = TEST_ORDER.flatMap((status) => numbered.filter(({ test }) => test.status === status));
  const rest = tests.length - shown;
  if (tests.length === 0) {
    return null;
  }
  return (
    <div className="grid justify-items-start gap-3">
      <ul aria-label={t("results.tests")} className="w-full border-t">
        {tests.slice(0, shown).map(({ key, test }) => (
          <TestRow key={key} run={run.id} test={test} />
        ))}
      </ul>
      {rest > 0 && (
        <Button onClick={() => setShown((current) => current + PAGE)}>
          {t("results.more", { count: Math.min(rest, PAGE) })}
        </Button>
      )}
      {run.omitted > 0 && (
        <p className="text-sm text-muted">{t("results.omitted", { count: run.omitted })}</p>
      )}
    </div>
  );
}
