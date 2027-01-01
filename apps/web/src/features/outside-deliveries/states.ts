import {
  describeOutsideDelivery,
  type OutsideDelivery,
  type OutsideDeliveryStatus,
  type OutsideProgramStanding,
  type OutsideProgramState,
  type OutsideSite,
} from "@opsifier/contract";
import { useTranslation } from "react-i18next";
import type { Language } from "../../i18n";
import type { VisualState } from "../../ui";
import { useBusyReason } from "../outside-sites/states";

/** A program that was never put there is no problem. One that is there and can't be asked is. */
export const standingLamps: Record<OutsideProgramStanding, VisualState> = {
  ready: "running",
  no_key: "stopped",
  never_seen: "stopped",
  silent: "unknown",
  other_program: "degraded",
  two_servers: "degraded",
};

export const deliveryLamps: Record<OutsideDeliveryStatus, VisualState> = {
  running: "progress",
  delivered: "running",
  undone: "failed",
  stopped: "stopped",
  stuck: "failed",
};

/** Why nothing can be asked of the program of a site for now. */
export function useAskingReason(): (
  site: Pick<OutsideSite, "atWork" | "reading">,
  program: Pick<OutsideProgramState, "standing">,
) => string | undefined {
  const { t } = useTranslation("outside-deliveries");
  const busy = useBusyReason();
  return (site, { standing }) =>
    busy(site) ?? (standing === "ready" ? undefined : t(`standing.${standing}.reason`));
}

/** How a delivery goes, or went, in the reader's language. */
export function useDeliverySentence(): (delivery: OutsideDelivery) => string {
  const { i18n } = useTranslation();
  return (delivery) => describeOutsideDelivery(delivery, i18n.language as Language);
}
