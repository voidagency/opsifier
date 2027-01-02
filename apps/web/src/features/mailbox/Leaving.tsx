import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { FormBanner } from "../../ui";
import { serviceQuery, useServiceParams } from "../services/api";
import { mailboxQuery } from "./api";
import { isLeaving, SentTo } from "./SentTo";
import { ToRestart } from "./ToRestart";
import { isOut } from "./taking";

/** What still reaches people: said on every page of a mailbox, since it is there to keep that from happening. */
export function Leaving() {
  const { t } = useTranslation("mailbox");
  const { project, service } = useServiceParams();
  const { data: detail } = useQuery(serviceQuery(project, service));
  const { data } = useQuery(mailboxQuery(project, service));
  if (isOut(detail)) {
    return <FormBanner title={t("leaving.out.title")}>{t("leaving.out.what")}</FormBanner>;
  }
  if (data === undefined) {
    return null;
  }
  const leaving = data.found.filter(isLeaving);
  // Given by hand, for a place where the panel doesn't look, and added since the mailbox was deployed.
  const waiting = data.hosts.filter(
    (host) => !data.inForce.includes(host) && !data.found.some((one) => one.host === host),
  );
  const count = leaving.length + waiting.length;
  return (
    <>
      {count > 0 && (
        <FormBanner tone="warning" title={t("leaving.title", { count })}>
          <ul className="grid gap-0.5">
            {leaving.map((one) => (
              <li key={`${one.service} ${one.variable} ${one.host}`}>
                <SentTo found={one} reason={one.reason} />
              </li>
            ))}
            {waiting.map((host) => (
              <li key={host} className="[overflow-wrap:anywhere]">
                {t("leaving.notYetByHand", { host })}
              </li>
            ))}
          </ul>
          {leaving.some(({ reason }) => reason === "not_answered") && (
            <Link
              to="/projects/$project/mailbox/$service/servers"
              params={{ project, service }}
              className="underline underline-offset-4"
            >
              {t("leaving.add")}
            </Link>
          )}
        </FormBanner>
      )}
      <ToRestart late={data.toRestart} />
    </>
  );
}
