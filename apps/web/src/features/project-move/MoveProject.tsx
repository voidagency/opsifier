import type { ProjectMoving } from "@opsifier/contract";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, type ButtonProps, FormBanner } from "../../ui";
import { type FollowedAction, useFollowedAction } from "../activity/FollowedAction";
import { useServerName } from "../nodes/servers";
import { MoveDialog } from "./MoveDialog";

/** Moves what a project has on a server to another one. Once it is on its way, shows where it is at. */
export function MoveProject({
  project,
  from,
  moving,
  log,
  ...look
}: {
  project: string;
  from: string;
  moving: ProjectMoving | null;
  log: FollowedAction;
} & Pick<ButtonProps, "size" | "variant">) {
  const { t } = useTranslation("project-move");
  const nameOf = useServerName();
  const [open, setOpen] = useState(false);
  if (moving !== null) {
    const { actionId, service } = moving;
    const to = nameOf(moving.to);
    return (
      <Button
        {...look}
        disabled={actionId === null}
        onClick={() => actionId !== null && log.follow(actionId)}
      >
        {service === null ? t("moving", { to }) : t("serviceMoving", { service, to })}
      </Button>
    );
  }
  return (
    <>
      <Button
        {...look}
        aria-label={t("buttonOf", { project, from: nameOf(from) })}
        onClick={() => setOpen(true)}
      >
        {t("button")}
      </Button>
      {open && (
        <MoveDialog
          project={project}
          from={from}
          onClose={() => setOpen(false)}
          onStarted={({ id }) => log.follow(id)}
        />
      )}
    </>
  );
}

/** Says on the pages of a project that it is on its way, and why nothing in it can be changed. */
export function MovingNotice({ project, moving }: { project: string; moving: ProjectMoving | null }) {
  const { t } = useTranslation("project-move");
  const nameOf = useServerName();
  const log = useFollowedAction();
  const actionId = moving?.actionId ?? null;
  const service = moving?.service ?? null;
  return (
    <>
      {moving !== null && (
        <FormBanner
          tone="info"
          title={t("notice.title", { project: service ?? project, to: nameOf(moving.to) })}
          className="mb-6"
        >
          <p className="max-w-[70ch]">
            {service === null
              ? t("notice.description", { from: nameOf(moving.from) })
              : t("notice.serviceDescription", { project, from: nameOf(moving.from) })}
          </p>
          {actionId !== null && (
            <Button size="sm" className="mt-2" onClick={() => log.follow(actionId)}>
              {t("notice.follow")}
            </Button>
          )}
        </FormBanner>
      )}
      {log.dialog}
    </>
  );
}
