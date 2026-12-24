import type { DnsName } from "@opsifier/contract";
import { useTranslation } from "react-i18next";
import { Button, Lamp, type VisualState } from "../../ui";

const states: Record<DnsName["state"], VisualState> = {
  here: "running",
  elsewhere: "degraded",
  nowhere: "stopped",
  unknown: "unknown",
};

/** Where a name leads, in words: the addresses, or the name it takes after. */
export function LeadsTo({ name }: { name: Pick<DnsName, "leadsTo" | "follows"> }) {
  const { t } = useTranslation("dns");
  return (
    <span className="min-w-0">
      <span className="font-mono wrap-anywhere">
        {name.leadsTo.length === 0 ? t("nowhere") : name.leadsTo.join(", ")}
      </span>
      {name.follows !== null && ` ${t("follows", { name: name.follows })}`}
    </span>
  );
}

export function DnsLamp({ state }: { state: DnsName["state"] }) {
  const { t } = useTranslation("dns");
  return <Lamp state={states[state]} label={t(`state.${state}`)} />;
}

/**
 * Under a domain whose name doesn't lead here: where it does, and the way to send it here. A name that
 * is where it should be has nothing to say.
 */
export function DnsLead({ name, onPoint }: { name: DnsName | undefined; onPoint: (name: string) => void }) {
  const { t } = useTranslation("dns");
  if (name === undefined || name.state === "here") {
    return null;
  }
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
      <DnsLamp state={name.state} />
      <span>{t("leadsTo")}</span>
      <LeadsTo name={name} />
      {name.locked === null ? (
        <Button
          size="sm"
          onClick={() => onPoint(name.name)}
          aria-label={t("pointNamed", { name: name.name })}
        >
          {t("point")}
        </Button>
      ) : (
        <span>{t(`locked.${name.locked}`, { zone: name.zone })}</span>
      )}
    </div>
  );
}
