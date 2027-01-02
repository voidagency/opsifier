import type { MailboxState } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import { Button, FormBanner, toast } from "../../ui";
import { useActionFollower } from "../services/ActionFollower";
import { servicesApi, useServiceParams } from "../services/api";
import { mailboxQuery, SOON_MS } from "./api";

/**
 * The services that run since before the mailbox answered, and may go on sending for real. Nothing restarts them but
 * this button, which does it for all of them: each keeps the version it runs.
 */
export function ToRestart({ late }: { late: MailboxState["toRestart"] }) {
  const { t } = useTranslation(["mailbox", "common"]);
  const { project, service } = useServiceParams();
  const follow = useActionFollower();
  /** Those asked for. Each leaves the list by itself once it has started again. */
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set());
  const isPending = late.some((one) => asked.has(one.service));
  useQuery({ ...mailboxQuery(project, service), refetchInterval: isPending ? SOON_MS : false });
  if (late.length === 0) {
    return null;
  }

  const failed = (name: string, reason: string | undefined) => {
    setAsked((before) => new Set([...before].filter((other) => other !== name)));
    toast.error(t("restart.failed", { service: name }), reason);
  };
  const restart = async () => {
    const names = late.map((one) => one.service);
    setAsked(new Set(names));
    for (const name of names) {
      try {
        const action = await servicesApi.restart(project, name);
        follow(action.id, {
          success: () => undefined,
          failure: (ended) => failed(name, ended.error ?? undefined),
        });
      } catch (error) {
        // One that can't be restarted now is no reason to have the mail of the others leave.
        failed(name, errorMessage(error, t));
      }
    }
  };

  return (
    <FormBanner tone="warning" title={t("restart.title", { count: late.length })}>
      <p>{t("restart.why")}</p>
      <ul className="grid gap-0.5">
        {late.map((one) => (
          <li key={one.service} className="[overflow-wrap:anywhere]">
            {t("restart.service", { service: one.service, hosts: one.hosts.join(", ") })}
          </li>
        ))}
      </ul>
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button size="sm" pending={isPending} onClick={restart}>
          {t("restart.action", { count: late.length })}
        </Button>
        <span>{t("restart.hint")}</span>
      </div>
    </FormBanner>
  );
}
