import { type DomainsOverview, MAIN_NODE } from "@opsifier/contract";
import { useTranslation } from "react-i18next";
import { FormBanner } from "../../ui";
import { isShown } from "../nodes/chosen";
import { useServerName } from "../nodes/servers";
import { addressOf, isShut, passedOnBy } from "./api";

interface Props {
  overview: DomainsOverview;
  /** The server the list is narrowed to, or null for all of them. */
  node: string | null;
}

/** The servers that could not be asked, whose domains the list goes without. */
export function MissingNodes({ overview, node }: Props) {
  const { t } = useTranslation("domains");
  const missing = (overview.nodes ?? [])
    .filter(({ name, available }) => !available && isShown(node, name))
    .map(({ name }) => name);
  return missing.length === 0 ? null : (
    <FormBanner tone="warning">
      {t("missingNodes", { count: missing.length, nodes: missing.join(", ") })}
    </FormBanner>
  );
}

/** Where DNS records must point: at the server that answers for the domain, which may be any of several. */
export function DnsTargets({ overview, node }: Props) {
  const { t } = useTranslation("domains");
  const nameOf = useServerName();
  const targets = [
    { name: MAIN_NODE, label: nameOf(null), ip: overview.serverIp },
    ...(overview.nodes ?? []).map(({ name }) => ({ name, label: name, ip: addressOf(overview, name) })),
  ].flatMap(({ name, label, ip }) => (ip !== null && isShown(node, name) ? [{ name, label, ip }] : []));
  const [only] = targets;
  if (only === undefined) {
    return null;
  }
  if (targets.length === 1) {
    const other = passedOnBy(overview, only.name === MAIN_NODE ? null : only.name);
    return (
      <p className="text-xs text-muted">
        {t("dnsHint", { ip: only.ip })}
        {other !== null && ` ${t("dnsPassedOn", { ip: other })}`}
        {isShut(overview, only.name) && ` ${t("dnsThroughPanel", { node: only.name })}`}
      </p>
    );
  }
  return (
    <div className="grid gap-1 text-xs text-muted">
      <p>{t("dnsHintSeveral")}</p>
      <dl className="m-0 grid w-fit grid-cols-[auto_auto] gap-x-4 gap-y-0.5">
        {targets.map(({ name, label, ip }) => (
          <div key={name} className="contents">
            <dt>{label}</dt>
            <dd className="m-0 font-mono">{ip}</dd>
          </div>
        ))}
      </dl>
      <p>{t("dnsPassedOnSeveral")}</p>
    </div>
  );
}
