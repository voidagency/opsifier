import {
  type FileComparison,
  type FileCopy,
  type FileSource,
  fileSourceStanding,
  isComparisonCurrent,
} from "@opsifier/contract";
import { Pencil, Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { formatBytes, formatDateTime, formatRelativeTime } from "../../lib/format";
import { Button, CopyButton, FormBanner, Lamp, MonoValue } from "../../ui";
import { standingStates } from "./state";

const at = ({ host, port, user }: FileSource): string => `${user}@${host}${port === 22 ? "" : `:${port}`}`;

/** The one line that lets the panel read that folder, to be added on the other server. */
function KeyLine({ source }: { source: FileSource }) {
  const { t } = useTranslation("file-sources");
  return (
    <div className="flex items-start gap-1 rounded-sm bg-wash py-1.5 pr-1.5 pl-3">
      <code className="max-h-40 min-w-0 flex-1 overflow-y-auto py-1 font-mono text-xs break-all select-all">
        {source.authorizedKey}
      </code>
      <CopyButton value={source.authorizedKey} label={t("line.copy")} />
    </div>
  );
}

/** What is left to do once, on the other server and here, before the first comparison. */
function Steps({ source, onTrust }: { source: FileSource; onTrust?: () => void }) {
  const { t } = useTranslation("file-sources");
  const steps: Array<{ key: string; title: string; body: ReactNode }> = [
    {
      key: "line",
      title: t("steps.line", { user: source.user }),
      body: (
        <>
          <KeyLine source={source} />
          <p className="text-xs text-muted">{t("steps.lineHint")}</p>
        </>
      ),
    },
    {
      key: "identity",
      title: t(source.hostKnown ? "steps.identityKnown" : "steps.identity"),
      body: source.hostKnown ? null : onTrust === undefined ? (
        <p className="text-xs text-muted">{t("steps.identityAdmin")}</p>
      ) : (
        <Button size="sm" className="w-fit" onClick={onTrust}>
          {t("steps.identityConfirm")}
        </Button>
      ),
    },
    { key: "compare", title: t("steps.compare"), body: null },
  ];
  return (
    <ol className="grid gap-3">
      {steps.map(({ key, title, body }, index) => (
        <li key={key} className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-2 text-sm">
          <span aria-hidden="true" className="font-mono text-muted">
            {index + 1}
          </span>
          <div className="grid min-w-0 gap-1.5">
            <p>{title}</p>
            {body}
          </div>
        </li>
      ))}
    </ol>
  );
}

/** What a copy would bring and leave, in figures, with a few names on demand. */
function Comparison({ found }: { found: FileComparison }) {
  const { t, i18n } = useTranslation("file-sources");
  const count = (value: number) => value.toLocaleString(i18n.language);
  const figures = [
    { key: "new", value: count(found.newFiles) },
    { key: "changed", value: count(found.changedFiles) },
    { key: "extra", value: found.extraFiles === null ? "—" : count(found.extraFiles) },
    { key: "size", value: formatBytes(found.copyBytes) },
  ];
  return (
    <div className="grid gap-3">
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-4">
        {figures.map(({ key, value }) => (
          <div key={key} className="min-w-0">
            <dt className="text-xs text-muted">{t(`figures.${key}`)}</dt>
            <dd className="font-mono">{value}</dd>
          </div>
        ))}
      </dl>
      {found.problems.length > 0 && (
        <FormBanner tone="warning" title={t("problems")}>
          <ul className="font-mono text-xs">
            {found.problems.map((problem) => (
              <li key={problem} className="break-all">
                {problem}
              </li>
            ))}
          </ul>
        </FormBanner>
      )}
      {(found.examples.length > 0 || found.leftOut > 0) && (
        <details className="text-xs text-muted">
          <summary className="w-fit cursor-pointer hover:text-ink">{t("details")}</summary>
          <div className="mt-1.5 grid gap-1.5">
            <p>
              {t("there", { count: found.sourceFiles, shown: count(found.sourceFiles) })},{" "}
              {formatBytes(found.sourceBytes)}.
              {found.localFiles !== null &&
                ` ${t("here", { count: found.localFiles, shown: count(found.localFiles) })}.`}
            </p>
            {found.leftOut > 0 && (
              <p>{t("leftOut", { count: found.leftOut, shown: count(found.leftOut) })}</p>
            )}
            <ul>
              {found.examples.map(({ change, path }) => (
                <li key={`${change}:${path}`} className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-2">
                  <span>{t(`changes.${change}`)}</span>
                  <span className="font-mono break-all">{path}</span>
                </li>
              ))}
            </ul>
          </div>
        </details>
      )}
    </div>
  );
}

function LastCopy({ copy, onLog }: { copy: FileCopy; onLog: () => void }) {
  const { t, i18n } = useTranslation("file-sources");
  const count = (value: number) => value.toLocaleString(i18n.language);
  const nothing = copy.copiedFiles + copy.deletedFiles === 0;
  return (
    <p className="text-sm">
      {(copy.outcome === "succeeded" || copy.outcome === "partial") && nothing
        ? t(copy.outcome === "partial" ? "copied.unread" : "copied.nothing")
        : copy.outcome === "succeeded" || copy.outcome === "partial"
          ? [
              t("copied.files", { count: copy.copiedFiles, shown: count(copy.copiedFiles) }),
              formatBytes(copy.copiedBytes),
              ...(copy.deletedFiles > 0
                ? [t("copied.deleted", { count: copy.deletedFiles, shown: count(copy.deletedFiles) })]
                : []),
            ].join(", ")
          : t(`copied.${copy.outcome}`)}{" "}
      <button
        type="button"
        onClick={onLog}
        className="text-muted underline underline-offset-2 hover:text-ink"
      >
        {t("log")}
      </button>
    </p>
  );
}

/** One folder of another server: how it stands, what is left to do, and what can be asked of it. */
export function SourceRow({
  source,
  working,
  failure,
  compareRefused,
  changeRefused,
  onTrust,
  onCompare,
  onCopy,
  onEdit,
  onRemove,
  onLog,
}: {
  source: FileSource;
  /** What is going on about it now, drawn in the row. */
  working: ReactNode;
  /** Why what was last asked from here did not work out. */
  failure: { title: string; reason: string | null } | null;
  /** Why nothing can be compared or copied, and why nothing can be changed. */
  compareRefused?: string;
  changeRefused?: string;
  onTrust?: () => void;
  onCompare: () => void;
  onCopy: () => void;
  onEdit: () => void;
  onRemove: () => void;
  onLog: (actionId: string) => void;
}) {
  const { t, i18n } = useTranslation(["file-sources", "common"]);
  const { lastComparison, lastCopy } = source;
  const standing = fileSourceStanding(source);
  const current = isComparisonCurrent(source);
  const when = current ? lastComparison?.comparedAt : lastCopy?.finishedAt;
  const starting = lastComparison === null && lastCopy === null;
  const target = [source.volumeName, source.folder].filter((part) => part !== "").join("/");
  const notReady = !source.volumeMounted
    ? t("refused.volume")
    : source.hostKnown
      ? undefined
      : t("refused.identity");

  return (
    <li className="grid gap-4 border-b py-4 last:border-b-0">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3">
        <div className="grid min-w-0 gap-1">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
            <Lamp
              state={working === null ? standingStates[standing] : "progress"}
              size="md"
              showLabel
              label={working === null ? t(`standing.${standing}`) : t("standing.working")}
            />
            {working === null && when !== undefined && (
              <span className="text-xs text-muted" title={formatDateTime(when, i18n.language)}>
                {formatRelativeTime(when, i18n.language)}
              </span>
            )}
          </p>
          <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
            <MonoValue value={at(source)} truncate />
            <MonoValue value={source.sourceFolder} className="[overflow-wrap:anywhere]" />
            <span aria-hidden="true" className="text-muted">
              →
            </span>
            <MonoValue value={target} truncate />
          </p>
          {source.exclude.length > 0 && (
            <p className="text-xs text-muted">
              {t("excluded")} <span className="font-mono">{source.exclude.join(", ")}</span>
            </p>
          )}
        </div>
        <span className="flex items-center gap-1">
          <Button
            size="icon"
            variant="ghost"
            aria-label={t("edit")}
            tooltip={t("edit")}
            disabledReason={changeRefused}
            onClick={onEdit}
          >
            <Pencil aria-hidden="true" className="size-4" />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            aria-label={t("remove.action")}
            tooltip={t("remove.action")}
            disabledReason={changeRefused}
            onClick={onRemove}
          >
            <Trash2 aria-hidden="true" className="size-4" />
          </Button>
        </span>
      </div>

      {/* What it had to say before is about to change. */}
      {working ?? (
        <>
          {failure !== null && <FormBanner title={failure.title}>{failure.reason}</FormBanner>}

          {starting ? (
            <Steps source={source} onTrust={onTrust} />
          ) : (
            <>
              {current && lastComparison !== null ? (
                <Comparison found={lastComparison} />
              ) : (
                lastCopy !== null && <LastCopy copy={lastCopy} onLog={() => onLog(lastCopy.actionId)} />
              )}
              {!source.hostKnown && (
                <div className="grid gap-1.5 text-sm">
                  <p>{t("steps.identity")}</p>
                  {onTrust === undefined ? (
                    <p className="text-xs text-muted">{t("steps.identityAdmin")}</p>
                  ) : (
                    <Button size="sm" className="w-fit" onClick={onTrust}>
                      {t("steps.identityConfirm")}
                    </Button>
                  )}
                </div>
              )}
              <details className="text-xs text-muted">
                <summary className="w-fit cursor-pointer hover:text-ink">{t("line.title")}</summary>
                <div className="mt-1.5 grid gap-1.5">
                  <KeyLine source={source} />
                  <p>{t("steps.lineHint")}</p>
                </div>
              </details>
            </>
          )}

          <div className="flex flex-wrap gap-2">
            <Button
              variant={starting ? "primary" : "secondary"}
              disabledReason={compareRefused ?? notReady}
              onClick={onCompare}
            >
              {t("compare")}
            </Button>
            {!starting && (
              <Button disabledReason={compareRefused ?? notReady} onClick={onCopy}>
                {t("copy.action")}
              </Button>
            )}
          </div>
        </>
      )}
    </li>
  );
}
