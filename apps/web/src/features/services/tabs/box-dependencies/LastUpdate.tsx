import type {
  DependencyOutcome,
  DependencyProject,
  DependencyTarget,
  DependencyUpdate,
  DependencyUpdateResult,
  UpdateBoxDependenciesRequest,
} from "@opsifier/contract";
import { Link } from "@tanstack/react-router";
import { PackageCheck, ScrollText } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime, formatRelativeTime } from "../../../../lib/format";
import { Badge, type BadgeTone, Button, SectionIntro } from "../../../../ui";
import { useServiceParams } from "../../api";
import { LOCK_FILES, MANAGER_NAMES } from "./names";

/** Packages listed before the rest is folded away. */
const FOLDED = 8;

const tones: Readonly<Record<DependencyOutcome, BadgeTone>> = {
  updated: "ok",
  unchanged: "off",
  failed: "bad",
  skipped: "off",
};

/** Updated all the same, and so with something left to do. */
const isUnfinished = ({ outcome, brokenPatches }: DependencyUpdateResult): boolean =>
  outcome === "updated" && brokenPatches.length > 0;

/** Put back for the patches it would have left without effect. */
const isRefusedOverPatches = ({ outcome, brokenPatches }: DependencyUpdateResult): boolean =>
  outcome === "failed" && brokenPatches.length > 0;

/** What didn't go as asked comes first: it is what's left to deal with. */
const RANK: Readonly<Record<DependencyOutcome, number>> = { failed: 0, skipped: 2, unchanged: 3, updated: 4 };
const rankOf = (result: DependencyUpdateResult): number => (isUnfinished(result) ? 1 : RANK[result.outcome]);

/** What to ask for to get the version a package was refused. Null when the last check no longer has it. */
function targetOf(
  project: DependencyProject | undefined,
  { name, wanted }: DependencyUpdateResult,
): DependencyTarget | null {
  const found = project?.packages.find((candidate) => candidate.name === name);
  if (found?.compatible === wanted) {
    return "compatible";
  }
  return found?.latest === wanted ? "latest" : null;
}

const patchWords = ({ brokenPatches }: DependencyUpdateResult) => ({
  count: brokenPatches.length,
  patches: brokenPatches.join(", "),
});

/**
 * What an update does to the patches a project makes to its packages: refused for one that no longer
 * applies, it can be asked for all the same, and kept in spite of one, it is not finished.
 */
function PatchesNote({
  result,
  disabledReason,
  onInsist,
}: {
  result: DependencyUpdateResult;
  disabledReason: string | undefined;
  /** Null when there is nothing to ask for again. */
  onInsist: (() => Promise<void>) | null;
}) {
  const { t } = useTranslation("service-box-dependencies");
  const [pending, setPending] = useState(false);
  const { name, outcome } = result;
  const words = patchWords(result);

  if (outcome === "updated") {
    return (
      <span className="max-w-[90ch] text-xs [overflow-wrap:anywhere]">
        {t("lastUpdate.unfinished", words)}
      </span>
    );
  }
  if (onInsist === null) {
    return null;
  }
  return (
    <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
      <Button
        size="sm"
        icon={<PackageCheck aria-hidden="true" className="size-3.5" />}
        pending={pending}
        disabledReason={disabledReason}
        onClick={async () => {
          setPending(true);
          await onInsist().finally(() => setPending(false));
        }}
      >
        {t("lastUpdate.insist")}
        <span className="sr-only">: {name}</span>
      </Button>
      <span className="max-w-[70ch] text-xs text-muted">{t("lastUpdate.insistHint", words)}</span>
    </span>
  );
}

export interface LastUpdateProps {
  update: DependencyUpdate;
  /** The same project in the last check. */
  project: DependencyProject | undefined;
  /** Why nothing can be updated for now. */
  disabledReason: string | undefined;
  onUpdate: (request: UpdateBoxDependenciesRequest) => Promise<void>;
  onLog: () => void;
}

/** What became of each package of the last update, with the reason of those that stayed where they were. */
export function LastUpdate({ update, project, disabledReason, onUpdate, onLog }: LastUpdateProps) {
  const { t, i18n } = useTranslation("service-box-dependencies");
  const params = useServiceParams();
  const [open, setOpen] = useState(false);
  const { folder, manager } = update;
  const results = [...update.results].sort((a, b) => rankOf(a) - rankOf(b));
  const rows = open ? results : results.slice(0, FOLDED);
  const updated = results.filter(({ outcome }) => outcome === "updated").length;

  return (
    <section className="grid gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid gap-1">
          <SectionIntro pictogram="activity" title={t("lastUpdate.title")} />
          <p className="text-sm text-muted">
            <span title={formatDateTime(update.finishedAt, i18n.language)}>
              {formatRelativeTime(update.finishedAt, i18n.language)}
            </span>
            {" · "}
            <span className={folder === "." ? undefined : "font-mono"}>
              {folder === "." ? t("root") : folder}
            </span>
            {" · "}
            {MANAGER_NAMES[manager]}
            {" · "}
            {t("lastUpdate.updated", { count: updated, total: results.length })}
          </p>
        </div>
        <Button size="sm" icon={<ScrollText aria-hidden="true" className="size-3.5" />} onClick={onLog}>
          {t("log")}
        </Button>
      </div>

      <ul aria-label={t("lastUpdate.title")} className="border-t">
        {rows.map((result) => {
          const { name, from, wanted, to, outcome, brokenPatches } = result;
          const target = targetOf(project, result);
          // The panel's own words come in English: what they say of the patches is said here instead.
          const [said = "", ...more] = result.reason?.split("\n") ?? [];
          const reason = [
            isRefusedOverPatches(result) ? t("lastUpdate.lost", patchWords(result)) : said,
            ...more,
          ]
            .join("\n")
            .trim();
          return (
            <li key={name} className="grid gap-1 border-b py-2 text-sm">
              <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <Badge tone={isUnfinished(result) ? "busy" : tones[outcome]}>
                  {result.review?.length ? t("review") : t(`outcomes.${outcome}`)}
                </Badge>
                <span className="font-mono text-xs [overflow-wrap:anywhere]">{name}</span>
                <span className="font-mono text-xs text-muted">
                  {outcome === "updated"
                    ? `${from} → ${to}`
                    : t("lastUpdate.stayed", { version: to, wanted })}
                </span>
              </span>
              {reason !== "" && (
                <span className="max-w-[90ch] text-xs whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">
                  {reason}
                </span>
              )}
              {brokenPatches.length > 0 && (
                <PatchesNote
                  result={result}
                  disabledReason={disabledReason}
                  onInsist={
                    target === null
                      ? null
                      : () =>
                          onUpdate({
                            folder,
                            manager,
                            packages: [{ name, to: target }],
                            allowBrokenPatches: true,
                          })
                  }
                />
              )}
            </li>
          );
        })}
      </ul>

      {results.length > FOLDED && (
        <div>
          <Button
            size="sm"
            variant="ghost"
            className="-ml-2.5"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
          >
            {open ? t("lastUpdate.fewer") : t("lastUpdate.all", { count: results.length })}
          </Button>
        </div>
      )}

      {updated > 0 && (
        <p className="text-sm text-muted">
          {t("lastUpdate.next", { lock: LOCK_FILES[manager] })}{" "}
          <Link
            to="/projects/$project/box/$service/repository"
            params={params}
            className="underline underline-offset-2 hover:text-ink"
          >
            {t("lastUpdate.commit")}
          </Link>
        </p>
      )}
    </section>
  );
}
