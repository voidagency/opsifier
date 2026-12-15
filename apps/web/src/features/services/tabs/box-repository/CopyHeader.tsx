import type { BoxRepositoryLink, BoxWorkingCopy } from "@opsifier/contract";
import { Download, GitBranch, RefreshCw } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, FormBanner, Lamp } from "../../../../ui";
import { UPDATE_ACTION_TYPE } from "../box-dependencies/api";
import {
  boxRepositoryApi,
  COMMIT_ACTION_TYPE,
  PULL_ACTION_TYPE,
  PUSH_ACTION_TYPE,
  SWITCH_ACTION_TYPE,
} from "./api";
import { BranchDialog } from "./BranchDialog";
import { FailureBanner, type Operations, useOperation, whyNotExchange } from "./operations";

/** What each Action is called while it runs. Their types have dots in them, which texts can't be named by. */
export const RUNNING: Readonly<Record<string, "pull" | "switch" | "commit" | "push" | "packages">> = {
  [PULL_ACTION_TYPE]: "pull",
  [SWITCH_ACTION_TYPE]: "switch",
  [COMMIT_ACTION_TYPE]: "commit",
  [PUSH_ACTION_TYPE]: "push",
  [UPDATE_ACTION_TYPE]: "packages",
};

export interface CopyHeaderProps {
  copy: BoxWorkingCopy;
  folder: string;
  link: BoxRepositoryLink | null;
  operations: Operations;
  busyReason: string | undefined;
  /** The Action running now, if it is one of this tab's. */
  running: { id: string; type: string } | null;
  onRefresh: () => Promise<unknown>;
}

/** Where the box's copy of the repository is at: its branch, its commit, and how far from the repository. */
export function CopyHeader({
  copy,
  folder,
  link,
  operations,
  busyReason,
  running,
  onRefresh,
}: CopyHeaderProps) {
  const { t } = useTranslation("service-box-repository");
  const { project, service, openLog } = operations;
  const { perform, failure } = useOperation(operations);
  const [changing, setChanging] = useState(false);
  const { branch, head, follows, behind, operation, origin, matchesLink } = copy;
  // A repository made in the console, and linked to nothing, has nothing to be ahead of.
  const compared = head !== null && (link !== null || origin !== null);
  // Against its own branch when the repository has it. Otherwise against all it has.
  const toPush = follows === null ? copy.commits.length + copy.commitsOmitted : copy.ahead;
  const pullReason = whyNotExchange(copy, link);
  const runningNow = running === null ? undefined : RUNNING[running.type];

  const state = [
    head === null ? t("state.noCommit") : null,
    compared && branch !== null && follows === null ? t("state.notThere") : null,
    compared && toPush > 0 ? t("state.toPush", { count: toPush }) : null,
    compared && follows !== null && toPush === 0 ? t("state.nothingToPush") : null,
    behind > 0 ? t("state.toPull", { count: behind }) : null,
  ].filter((part) => part !== null);

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="grid min-w-0 gap-1">
          <p className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <GitBranch aria-hidden="true" className="size-4 shrink-0 text-muted" />
            <span className="sr-only">{t("state.branch")}</span>
            <span className="font-mono font-medium [overflow-wrap:anywhere]">
              {branch ?? t("state.detached")}
            </span>
            {head !== null && <code className="font-mono text-xs text-muted">{head.slice(0, 7)}</code>}
          </p>
          <p className="text-sm text-muted tabular-nums empty:hidden">
            {folder !== "." && <span className="font-mono text-xs">{folder}</span>}
            {folder !== "." && state.length > 0 && " · "}
            {state.join(" · ")}
          </p>
          {running !== null && runningNow !== undefined && (
            <p role="status" className="flex flex-wrap items-center gap-x-2 text-sm">
              <Lamp state="progress" decorative />
              {t(`running.${runningNow}`)}
              <button
                type="button"
                onClick={() => openLog(running.id)}
                className="text-muted underline underline-offset-2 hover:text-ink"
              >
                {t("log")}
              </button>
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            icon={<Download aria-hidden="true" className="size-4" />}
            disabledReason={busyReason ?? (pullReason === null ? undefined : t(`reasons.${pullReason}`))}
            tooltip={t("pull.hint")}
            onClick={() => perform(() => boxRepositoryApi.pull(project, service), { title: t("pull.done") })}
          >
            {t("pull.submit")}
          </Button>
          <Button
            disabledReason={busyReason ?? (operation === null ? undefined : t("reasons.operation"))}
            onClick={() => setChanging(true)}
          >
            {t("branch.open")}
          </Button>
          <Button size="icon" aria-label={t("refresh")} tooltip={t("refresh")} onClick={onRefresh}>
            <RefreshCw aria-hidden="true" className="size-4" />
          </Button>
        </div>
      </div>

      <FailureBanner title={t("pull.failed")} failure={failure} onLog={openLog} />
      {operation !== null && (
        <FormBanner tone="warning" title={t(`operation.${operation}`)}>
          {t("operation.body")}
        </FormBanner>
      )}
      {branch === null && operation === null && (
        <FormBanner tone="warning" title={t("detached.title")}>
          {t("detached.body")}
        </FormBanner>
      )}
      {link === null && (
        <FormBanner tone="info" title={t("unlinked.title")}>
          {origin === null ? t("unlinked.body") : t("unlinked.bodyOrigin", { origin })}
        </FormBanner>
      )}
      {matchesLink === false && (
        <FormBanner tone="warning" title={t("mismatch.title")}>
          {t("mismatch.body", { origin })}
        </FormBanner>
      )}

      {changing && <BranchDialog copy={copy} operations={operations} onClose={() => setChanging(false)} />}
    </div>
  );
}
