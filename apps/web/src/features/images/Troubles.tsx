import type { ImageTrouble } from "@opsifier/contract";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { formatRelativeTime } from "../../lib/format";
import { FormBanner } from "../../ui";
import { useCurrentUser } from "../auth/session";
import { useProblemWords } from "./parts";

/** Where an administrator can do something about it. Nowhere for a Git host the panel has no account on. */
const remedy = ({ kind, name }: ImageTrouble) =>
  kind !== "host"
    ? ({ to: "/settings/server/image-building", words: "troubles.toBuilding" } as const)
    : name === "github.com"
      ? ({ to: "/settings/server/github", words: "troubles.toGithub" } as const)
      : null;

/** What keeps several images from being built: once for all of them, whatever their number. */
export function Troubles({ troubles }: { troubles: readonly ImageTrouble[] }) {
  const { t, i18n } = useTranslation("images");
  const said = useProblemWords();
  const admin = useCurrentUser()?.role === "admin";
  if (troubles.length === 0) {
    return null;
  }
  return (
    <section aria-label={t("troubles.title")} className="grid grid-cols-1 gap-2">
      {troubles.map((trouble) => {
        const fix = admin ? remedy(trouble) : null;
        const { reason } = trouble.problem.params ?? {};
        return (
          <FormBanner key={trouble.id} title={said(trouble.problem)}>
            {reason !== undefined && (
              <p className="font-mono text-xs break-words whitespace-pre-wrap">{reason}</p>
            )}
            <p>
              {t("troubles.holds", {
                count: trouble.images,
                since: formatRelativeTime(trouble.since, i18n.language),
              })}{" "}
              {fix !== null && (
                <Link to={fix.to} className="text-ink underline underline-offset-2">
                  {t(fix.words)}
                </Link>
              )}
            </p>
          </FormBanner>
        );
      })}
    </section>
  );
}
