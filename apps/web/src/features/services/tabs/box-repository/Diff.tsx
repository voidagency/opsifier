import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../../../lib/cn";
import { errorMessage } from "../../../../lib/forms";
import { FormBanner, Skeleton } from "../../../../ui";
import { boxRepositoryDiffQuery } from "./api";
import { type DiffLineKind, readDiff } from "./diff-lines";

/** The signs stay in the text, so a line reads as added or removed without its colour. */
const tones: Readonly<Record<DiffLineKind, string>> = {
  added: "bg-ok/12",
  removed: "bg-bad/12",
  context: "",
  place: "bg-wash text-muted",
  note: "text-muted",
};

export interface DiffProps {
  id: string;
  project: string;
  service: string;
  path: string;
}

/** What changed in one file since the last commit. */
export function Diff({ id, project, service, path }: DiffProps) {
  const { t } = useTranslation(["service-box-repository", "common"]);
  const { data, isPending, isError, error } = useQuery(boxRepositoryDiffQuery(project, service, path));
  const lines = useMemo(
    () => (data === undefined ? [] : readDiff(data.text).map((line, number) => ({ ...line, number }))),
    [data],
  );

  if (isPending) {
    return (
      <div id={id} className="pb-3">
        <Skeleton className="h-16" />
      </div>
    );
  }
  if (isError) {
    return (
      <div id={id} className="pb-3">
        <FormBanner>{errorMessage(error, t)}</FormBanner>
      </div>
    );
  }
  if (data.binary || lines.length === 0) {
    return (
      <p id={id} className="pb-3 text-sm text-muted">
        {t(data.binary ? "diff.binary" : "diff.empty")}
      </p>
    );
  }
  return (
    <div id={id} className="grid gap-2 pb-3">
      <section
        // biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, so the keyboard has to reach it
        tabIndex={0}
        aria-label={t("diff.label", { path })}
        className="max-h-96 overflow-auto rounded-sm border bg-raised py-1.5"
      >
        <pre className="w-max min-w-full font-mono text-xs leading-5">
          {lines.map(({ number, kind, text }) => (
            <span key={number} className={cn("block px-3", tones[kind])}>
              {text === "" ? " " : text}
            </span>
          ))}
        </pre>
      </section>
      {data.truncated && <p className="text-xs text-muted">{t("diff.truncated")}</p>}
    </div>
  );
}
