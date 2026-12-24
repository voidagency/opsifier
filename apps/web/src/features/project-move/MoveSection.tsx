import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useFollowedAction } from "../activity/FollowedAction";
import { isShown } from "../nodes/chosen";
import { useServerName, useServers } from "../nodes/servers";
import { projectQuery } from "../projects/api";
import { MoveProject } from "./MoveProject";

/** The project settings' way to another server: one button for each server that has something of it. */
export function MoveSection({ project }: { project: string }) {
  const { t } = useTranslation("project-move");
  const nameOf = useServerName();
  const log = useFollowedAction();
  const { data } = useQuery({ ...projectQuery(project), refetchInterval: 5_000 });
  const held = useServers()
    .map(({ key }) => ({
      key,
      count: data?.services.filter(({ node }) => isShown(key, node)).length ?? 0,
    }))
    .filter(({ count }) => count > 0);
  return (
    <>
      {held.length === 0 ? (
        <p className="text-sm text-muted">{t("section.nothing")}</p>
      ) : (
        <div className="grid gap-3">
          <ul className="grid gap-2">
            {held.map(({ key, count }) => (
              <li key={key} className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
                <span>{t("section.on", { server: nameOf(key), count })}</span>
                <MoveProject project={project} from={key} moving={data?.moving ?? null} log={log} />
              </li>
            ))}
          </ul>
          <p className="max-w-[70ch] text-sm text-muted">{t("section.service")}</p>
        </div>
      )}
      {log.dialog}
    </>
  );
}
