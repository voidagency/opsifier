import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { useNodes } from "../../../nodes/chosen";
import { serviceQuery } from "../../api";

/**
 * What stands in the way when a service has no GitHub account to use, and who can change it: the panel
 * may have none, or may not have given it to the server this service is on.
 */
export function NoGithubAccount({ project, service }: { project: string; service: string }) {
  const { t } = useTranslation("service-source");
  const { data } = useQuery(serviceQuery(project, service));
  const node = useNodes().find(({ name }) => name === data?.node);
  if (node === undefined || node.details?.credentials.github === null) {
    return (
      <Link to="/settings/server/github" className="underline underline-offset-2">
        {t("github.tokenLink")}
      </Link>
    );
  }
  return (
    <>
      {t("github.notGiven", { node: node.name })}{" "}
      {node.details === null ? (
        t("github.askToGive")
      ) : (
        <Link to="/settings/server/nodes" className="underline underline-offset-2">
          {t("github.giveLink")}
        </Link>
      )}
    </>
  );
}
