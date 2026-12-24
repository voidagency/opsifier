import type { MoveBlocker, MoveWarning, ProjectMovePlan } from "@opsifier/contract";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { formatBytes } from "../../lib/format";
import { FormBanner } from "../../ui";
import { actionLabel } from "../activity/labels";
import { useServerName } from "../nodes/servers";
import { serviceTypeLabel } from "../services/serviceState";

/** The values of a finding that name a server, which people here may call something else. */
const SERVERS: ReadonlySet<string> = new Set(["from", "to", "server"]);

/** The interface's words for a finding of the plan, falling back to the ones it came with. */
function useSaid(): (kind: "blocker" | "warning", finding: MoveBlocker | MoveWarning) => string {
  const { t } = useTranslation(["project-move", "activity", "services"]);
  const nameOf = useServerName();
  const named = (params: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(params).map(([key, value]) => [key, SERVERS.has(key) ? nameOf(value) : value]),
    );
  return (kind, { code, service, message, params }) =>
    t(`${kind}.${code === "apart" && params.milliseconds !== undefined ? "apartBy" : code}`, {
      ...named(params),
      service,
      action: actionLabel({ type: params.action ?? "", title: params.action ?? "" }, t),
      status: t(`services:status.${params.status}`, { defaultValue: params.status ?? "" }),
      needed: formatBytes(Number(params.needed)),
      free: formatBytes(Number(params.free)),
      defaultValue: message,
    });
}

/** One sentence each. Services that are told the same thing share theirs. */
function Findings({ sentences }: { sentences: readonly string[] }) {
  const lines: ReactNode[] = [...new Set(sentences)].map((sentence) => <li key={sentence}>{sentence}</li>);
  return lines.length === 1 ? <ul>{lines}</ul> : <ul className="grid list-disc gap-1 pl-4">{lines}</ul>;
}

/** What leaves, what stands in the way, and what will not be the same afterwards. */
export function MovePlan({ project, plan }: { project: string; plan: ProjectMovePlan }) {
  const { t, i18n } = useTranslation(["project-move", "services"]);
  const said = useSaid();
  const nameOf = useServerName();
  const { service, services, restarts, privateNetwork, blockers, warnings, volumeBytes, freeBytes } = plan;
  const [from, to] = [nameOf(plan.from), nameOf(plan.to)];
  return (
    <div className="grid gap-4 text-sm">
      <section aria-label={t("plan.services")} className="grid gap-2">
        <h3 className="font-medium">{t("plan.services")}</h3>
        <ul className="border-y">
          {services.map(({ name, type, volumeBytes: bytes }) => (
            <li key={name} className="flex items-baseline gap-3 border-b py-1.5 last:border-b-0">
              <span className="min-w-0 truncate font-mono">{name}</span>
              <span className="text-muted">{serviceTypeLabel(type, t)}</span>
              {bytes > 0 && (
                <span className="ml-auto font-mono text-xs text-muted tabular-nums">
                  {formatBytes(bytes)}
                </span>
              )}
            </li>
          ))}
        </ul>
        {volumeBytes > 0 && (
          <p className="text-muted">
            {freeBytes === null
              ? t("plan.files", { size: formatBytes(volumeBytes) })
              : t("plan.room", { size: formatBytes(volumeBytes), free: formatBytes(freeBytes), to })}
          </p>
        )}
      </section>
      {blockers.length > 0 ? (
        <FormBanner title={t("plan.blockers")}>
          <Findings sentences={blockers.map((blocker) => said("blocker", blocker))} />
        </FormBanner>
      ) : (
        <>
          {warnings.length > 0 && (
            <FormBanner tone="warning" title={t("plan.warnings")}>
              <Findings sentences={warnings.map((warning) => said("warning", warning))} />
            </FormBanner>
          )}
          <ul className="grid list-disc gap-1 pl-4 text-muted">
            <li>{service === null ? t("plan.away", { to }) : t("plan.serviceAway", { service, to })}</li>
            {restarts.length > 0 && (
              <li>
                {t("plan.restarts", {
                  count: restarts.length,
                  services: new Intl.ListFormat(i18n.language).format(
                    restarts.map((entry) =>
                      t("plan.restart", { service: entry.service, server: nameOf(entry.server) }),
                    ),
                  ),
                })}
              </li>
            )}
            {service !== null && (privateNetwork.enabled || privateNetwork.turnsOn) && (
              <li>{t("plan.sameAddress", { service, project })}</li>
            )}
            <li>{t("plan.back", { from })}</li>
            <li>{t("plan.kept", { from })}</li>
          </ul>
        </>
      )}
    </div>
  );
}
