import type { ExposedPorts } from "@opsifier/contract";
import { useTranslation } from "react-i18next";
import { Button, Lamp } from "../../../../ui";

/** More than these would be a list to read, and no longer a choice to make. */
const MAX_OFFERED = 3;

/** The ports the proxy could reach a service on: those its image declares first, since the others may be its own affair. */
export const reachablePorts = ({ ports, listening }: ExposedPorts): number[] =>
  (listening ?? [])
    .flatMap(({ port, reach }) => (reach === "itself" ? [] : [port]))
    .sort((one, other) => Number(ports.includes(other)) - Number(ports.includes(one)));

/**
 * Under a domain that leads to a port nobody answers on: what the service listens on instead, and the way to
 * lead there. A port that takes connections, or a service nothing is known of, has nothing to say.
 */
export function PortLead({
  service,
  port,
  known,
  onUse,
}: {
  service: string;
  port: number;
  known: ExposedPorts | undefined;
  /** Null for whoever can't change the domain. */
  onUse: ((port: number) => Promise<void>) | null;
}) {
  const { t, i18n } = useTranslation("service-domains");
  const listening = known?.listening ?? null;
  const there = listening?.find((one) => one.port === port);
  if (known === undefined || listening === null || there?.reach === "everywhere") {
    return null;
  }
  const listed = (ports: number[]) => new Intl.ListFormat(i18n.language).format(ports.map(String));
  const reachable = reachablePorts(known);
  // What an app opens first is not always its site: one that has just started is given the time to open it.
  const offered = there === undefined && !known.justStarted ? reachable.slice(0, MAX_OFFERED) : [];
  const says =
    there !== undefined
      ? t(`portLead.${there.reach}`, { service })
      : listening.length === 0
        ? t("portLead.none", { service })
        : reachable.length === 0
          ? t("portLead.otherItself", { service, ports: listed(listening.map((one) => one.port)) })
          : t("portLead.other", { service, ports: listed(reachable) });
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
      <span className="flex min-w-0 items-baseline gap-2">
        <Lamp state="degraded" label={t("portLead.label", { port })} />
        <span className="min-w-0 max-w-[640px]">
          {says}
          {known.justStarted &&
            there === undefined &&
            listening.length > 0 &&
            ` ${t("portLead.justStarted")}`}
        </span>
      </span>
      {onUse !== null &&
        offered.map((other) => (
          <Button key={other} size="sm" onClick={() => onUse(other)}>
            {t("portLead.use", { port: other })}
          </Button>
        ))}
    </div>
  );
}
