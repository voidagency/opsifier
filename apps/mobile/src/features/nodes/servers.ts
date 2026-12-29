import { MAIN_NODE } from "@opsifier/contract";
import { useI18n } from "../../i18n/I18nProvider";
import { useServerQuery } from "../../state/use-server-query";

export interface ServerChoice {
  /** The name of its node, or `main` for the panel's own server. */
  key: string;
  label: string;
  place: string | null;
  services: number;
  /** Why it takes nothing new now, `null` when it does. */
  shut: "away" | "outdated" | "closed" | null;
}

/** The servers of the panel, its own first. One alone is the common case: nothing is said of it then. */
export function useServers(): { servers: readonly ServerChoice[]; nameOf: (node?: string | null) => string } {
  const { t } = useI18n();
  const { data } = useServerQuery(["nodes"], (api) => api.nodes(), { staleTime: 60_000 });
  const main = data?.main.label ?? t("nodes.main");
  const servers: ServerChoice[] = [
    {
      key: MAIN_NODE,
      label: main,
      place: data?.main.place ?? null,
      services: data?.main.services ?? 0,
      shut: data?.main.closed === true ? "closed" : null,
    },
    ...(data?.nodes ?? []).map(
      (node): ServerChoice => ({
        key: node.name,
        label: node.name,
        place: node.place,
        services: node.services,
        shut:
          node.status !== "connected" ? "away" : !node.current ? "outdated" : node.closed ? "closed" : null,
      }),
    ),
  ];
  return {
    servers,
    nameOf: (node) => (node == null || node === MAIN_NODE ? main : node),
  };
}
