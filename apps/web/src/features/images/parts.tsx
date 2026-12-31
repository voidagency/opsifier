import {
  gainedBytes,
  type ImageBuild,
  type ImageBuildName,
  type ImageProblem,
  SHORT_COMMIT_CHARS,
} from "@opsifier/contract";
import { GitBranch, GitCommitHorizontal, Tag } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn";
import { formatBytes, formatDuration, formatRelativeTime } from "../../lib/format";
import { Badge, type BadgeTone, FormBanner } from "../../ui";
import { fateOf, type NameFate } from "./states";

export const shortCommit = (commit: string): string => commit.slice(0, SHORT_COMMIT_CHARS);

/** The time, each second while something goes on that is measured against it. */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) {
      return;
    }
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** A problem in the reader's language, or in the server's words when it has no others. */
export function useProblemWords(): (problem: ImageProblem) => string {
  const { t } = useTranslation("common");
  return ({ code, message, params }) => t(`apiErrors.${code}`, { ...params, defaultValue: message });
}

/** What is wrong, then what a step or another server said of it. */
export function ProblemBanner({ problem, children }: { problem: ImageProblem; children?: ReactNode }) {
  const said = useProblemWords();
  const details = [problem.params?.step, problem.params?.reason].filter((detail) => detail !== undefined);
  return (
    <FormBanner title={said(problem)}>
      {(details.length > 0 || children !== undefined) && (
        <div className="grid grid-cols-1 gap-1.5">
          {details.map((detail) => (
            <p key={detail} className="font-mono text-xs break-words whitespace-pre-wrap">
              {detail}
            </p>
          ))}
          {children}
        </div>
      )}
    </FormBanner>
  );
}

const refIcons = { branch: GitBranch, tag: Tag, commit: GitCommitHorizontal };

/** The branch, the Git tag or the commit something was built from. */
export function BuiltFrom({
  build,
  commit = false,
  className,
}: {
  build: Pick<ImageBuild, "ref" | "commit">;
  /** Adds the commit a branch or a tag was on. */
  commit?: boolean;
  className?: string;
}) {
  const { t } = useTranslation("images");
  const { kind, name } = build.ref;
  const Icon = refIcons[kind];
  return (
    <span className={cn("inline-flex min-w-0 max-w-full items-center gap-1.5", className)}>
      <Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted" />
      <span className="sr-only">{t(`ref.${kind}`)}</span>
      <span className="min-w-0 truncate font-mono text-sm" title={name}>
        {kind === "commit" ? shortCommit(name) : name}
      </span>
      {commit && kind !== "commit" && (
        <span className="shrink-0 font-mono text-xs text-muted">{shortCommit(build.commit)}</span>
      )}
    </span>
  );
}

const fateTones: Record<NameFate, BadgeTone> = {
  waiting: "busy",
  done: "ok",
  kept: "off",
  refused: "bad",
  failed: "bad",
  notGiven: "off",
};

/** The names of a build, each with what became of it. */
export function BuildNames({ build, most }: { build: Pick<ImageBuild, "names" | "status">; most?: number }) {
  const { t } = useTranslation("images");
  const shown = build.names.slice(0, most);
  const others = build.names.length - shown.length;
  if (shown.length === 0) {
    return null;
  }
  return (
    <ul className="flex min-w-0 flex-wrap items-center gap-1" aria-label={t("names.title")}>
      {shown.map((name: ImageBuildName) => {
        const fate = fateOf(name, build);
        return (
          <li key={name.name} title={t(`fate.${fate}`)} className="max-w-full">
            <Badge mono tone={fateTones[fate]} className="max-w-full">
              <span className="truncate">{name.name}</span>
              <span className="sr-only">{t(`fate.${fate}`)}</span>
            </Badge>
          </li>
        );
      })}
      {others > 0 && <li className="text-xs text-muted">{t("names.others", { count: others })}</li>}
    </ul>
  );
}

/** Who asked for a build, or what did. */
export function useStartedBy(): (
  build: Pick<ImageBuild, "trigger" | "originDetail" | "actorEmail">,
) => string {
  const { t } = useTranslation("images");
  return ({ trigger, originDetail, actorEmail }) =>
    [t(`trigger.${trigger}`), originDetail, actorEmail].filter((part) => part !== null).join(" · ");
}

const WAITS = {
  no_server: "wait.noServer",
  server_gone: "wait.serverGone",
  trouble: "wait.trouble",
} as const;

/** Why a build has not begun, in a few words. */
export function useWaitWords(): (build: Pick<ImageBuild, "wait">) => string {
  const { t } = useTranslation("images");
  return ({ wait }) =>
    wait === null || (wait.reason === "turn" && wait.ahead === 0)
      ? t("wait.next")
      : wait.reason === "turn"
        ? t("wait.turn", { count: wait.ahead })
        : t(WAITS[wait.reason]);
}

/** When a build was asked for, how long it took, what it weighs: whichever is known. */
export function BuildFacts({
  build,
  now,
  className,
}: {
  build: ImageBuild;
  now: number;
  className?: string;
}) {
  const { t, i18n } = useTranslation("images");
  const waits = useWaitWords();
  const startedBy = useStartedBy();
  const gained = gainedBytes(build);
  const facts = [
    formatRelativeTime(build.requestedAt, i18n.language, now),
    build.status === "waiting" ? waits(build) : null,
    build.startedAt === null ? null : formatDuration(build.startedAt, build.finishedAt, now),
    build.sizeBytes === null ? null : formatBytes(build.sizeBytes),
    gained === null ? null : t("build.gained", { size: formatBytes(gained) }),
    startedBy(build),
  ].filter((fact) => fact !== null);
  return <p className={cn("text-xs text-muted wrap-anywhere", className)}>{facts.join(" · ")}</p>;
}
