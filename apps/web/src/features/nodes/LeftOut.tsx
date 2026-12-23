import type { ServiceSummary } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { projectQuery, projectsQuery } from "../projects/api";

const MAX_NAMED = 3;

type Placed = Pick<ServiceSummary, "name" | "node">;

/** Says which services a part of the panel leaves out for now, because they are on a node. */
function LeftOut({ services }: { services: readonly Placed[] }) {
  const { t, i18n } = useTranslation("nodes");
  const away = services.flatMap(({ name, node }) => (node == null ? [] : [{ name, node }]));
  if (away.length === 0) {
    return null;
  }
  const listed = (words: string[]) => new Intl.ListFormat(i18n.language).format(words);
  return (
    <p className="max-w-[70ch] border-l-2 pl-3 text-sm text-muted">
      {away.length > MAX_NAMED
        ? t("leftOut.counted", {
            count: away.length,
            nodes: listed([...new Set(away.map(({ node }) => node))].sort()),
          })
        : t("leftOut.named", { services: listed(away.map(({ name, node }) => `${name} (${node})`)) })}
    </p>
  );
}

/** For a part of a project that only knows the services on the panel's own server. */
export function LeftOutOfProject({ project }: { project: string }) {
  const { data } = useQuery(projectQuery(project));
  return data === undefined ? null : <LeftOut services={data.services} />;
}

/** The same, for a page about every project. */
export function LeftOutOfPanel() {
  const { data } = useQuery(projectsQuery);
  return data === undefined ? null : (
    <LeftOut
      services={data.projects.flatMap(({ name: project, services }) =>
        services.map(({ name, node }) => ({ name: `${project}/${name}`, node })),
      )}
    />
  );
}
