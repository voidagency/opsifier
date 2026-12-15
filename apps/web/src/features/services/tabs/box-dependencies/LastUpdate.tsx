import type { DependencyOutcome, DependencyUpdate } from "@opsifier/contract";
import { Link } from "@tanstack/react-router";
import { ScrollText } from "lucide-react";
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

/** What didn't go as asked comes first: it is what's left to deal with. */
const RANK: Readonly<Record<DependencyOutcome, number>> = { failed: 0, skipped: 1, unchanged: 2, updated: 3 };

/** What became of each package of the last update, with the reason of those that stayed where they were. */
export function LastUpdate({ update, onLog }: { update: DependencyUpdate; onLog: () => void }) {
  const { t, i18n } = useTranslation("service-box-dependencies");
  const params = useServiceParams();
  const [open, setOpen] = useState(false);
  const results = [...update.results].sort((a, b) => RANK[a.outcome] - RANK[b.outcome]);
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
            <span className={update.folder === "." ? undefined : "font-mono"}>
              {update.folder === "." ? t("root") : update.folder}
            </span>
            {" · "}
            {MANAGER_NAMES[update.manager]}
            {" · "}
            {t("lastUpdate.updated", { count: updated, total: results.length })}
          </p>
        </div>
        <Button size="sm" icon={<ScrollText aria-hidden="true" className="size-3.5" />} onClick={onLog}>
          {t("log")}
        </Button>
      </div>

      <ul aria-label={t("lastUpdate.title")} className="border-t">
        {rows.map(({ name, from, wanted, to, outcome, reason }) => (
          <li key={name} className="grid gap-1 border-b py-2 text-sm">
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <Badge tone={tones[outcome]}>{t(`outcomes.${outcome}`)}</Badge>
              <span className="font-mono text-xs [overflow-wrap:anywhere]">{name}</span>
              <span className="font-mono text-xs text-muted">
                {outcome === "updated" ? `${from} → ${to}` : t("lastUpdate.stayed", { version: to, wanted })}
              </span>
            </span>
            {reason !== null && reason !== "" && (
              <span className="max-w-[90ch] text-xs whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">
                {reason}
              </span>
            )}
          </li>
        ))}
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
          {t("lastUpdate.next", { lock: LOCK_FILES[update.manager] })}{" "}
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
