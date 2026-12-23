import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { useNamed } from "./BringInDialog";
import { useNodes } from "./chosen";

/** Under a choice of destinations on a node: the panel's own that it was not given are not among them. */
export function MissingDestinations({ node }: { node: string | null | undefined }) {
  const { t } = useTranslation("nodes");
  const named = useNamed();
  const found = useNodes().find(({ name }) => name === node);
  if (found === undefined) {
    return null;
  }
  if (found.details === null) {
    // Only administrators are told what a server was given.
    return <p className="text-sm text-muted">{t("access.ask", { node: found.name })}</p>;
  }
  const missing = found.details.credentials.destinations.filter(({ given }) => !given);
  return missing.length === 0 ? null : (
    <p className="text-sm text-muted">
      {t("access.missing", { node: found.name, names: named(missing.map(({ name }) => name)) })}{" "}
      <Link to="/settings/server/nodes" className="underline underline-offset-2">
        {t("access.menu")}
      </Link>
    </p>
  );
}
