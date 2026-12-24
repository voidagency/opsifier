import { dnsRecordName, MAIN_NODE } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import { Switch, toast } from "../../ui";
import { useCurrentUser } from "../auth/session";
import { dnsApi, dnsNameQuery, recordNameOf } from "./api";

const TYPING_MS = 500;

interface PointHere {
  /** The box for the form that adds a domain. Null when there is nothing to offer. */
  offer: ReactNode;
  /** Sends the name here if that was asked, once the domain is there. */
  follow: () => Promise<void>;
}

/**
 * While a domain is being added: whether its name leads here, and if not, the offer to send it here along
 * with it. Only for an administrator, and only for a name whose records a connected account holds. One that
 * leads elsewhere may have visitors there: they are only taken from it when that is asked for.
 */
export function usePointHere(
  domain: { host: string; wildcard: boolean },
  /** The node that will answer on it, or null for the panel's own server. */
  servedBy: string | null,
  open: boolean,
  /** Given the Action that sends it here. */
  onStarted: (actionId: string) => void,
): PointHere {
  const { t } = useTranslation(["dns", "common"]);
  const user = useCurrentUser();
  const typed = dnsRecordName.safeParse(recordNameOf(domain));
  const wanted = typed.success ? typed.data : null;
  const [asked, setAsked] = useState<string | null>(null);
  /** Null until somebody chooses. */
  const [choice, setChoice] = useState<boolean | null>(null);

  useEffect(() => {
    setChoice(null);
    const timer = setTimeout(() => setAsked(wanted), TYPING_MS);
    return () => clearTimeout(timer);
  }, [wanted]);

  const { data } = useQuery({
    ...dnsNameQuery(asked ?? ""),
    enabled: open && asked !== null && user?.role === "admin",
  });
  const looked = data !== undefined && data.name === wanted && data.locked === null ? data : null;
  const main = looked?.servers.find(({ node }) => node === MAIN_NODE)?.address;
  // Nothing answers on it until it is added, so what counts is the server it leads to.
  const offered =
    looked !== null &&
    main !== undefined &&
    looked.server !== MAIN_NODE &&
    looked.server !== (servedBy ?? "");
  const chosen = choice ?? looked?.leadsTo.length === 0;

  return {
    offer: offered ? (
      <Switch
        label={t("offer.label")}
        hint={t("offer.hint", {
          from: looked.leadsTo.length === 0 ? t("nowhere") : looked.leadsTo.join(", "),
          to: main,
        })}
        checked={chosen}
        onCheckedChange={setChoice}
      />
    ) : null,
    follow: async () => {
      if (!offered || !chosen) {
        return;
      }
      try {
        const { id } = await dnsApi.point(looked.name, { to: { node: MAIN_NODE }, seen: looked.seen });
        onStarted(id);
      } catch (failure) {
        toast.error(t("offer.failed", { name: looked.name }), errorMessage(failure, t));
      }
    },
  };
}
