import { MAIN_NODE, type ManagedNode } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { nodesQuery } from "./api";

/** A server of this panel: its own, or one of its nodes. */
export interface PanelServerEntry {
  /** What it is chosen by: `main`, or the name of the node. */
  key: string;
  /** Null for the panel's own. */
  node: ManagedNode | null;
  /** What people read. */
  name: string;
  place: string | null;
  /** Takes no new service for now. */
  closed: boolean;
  services: number;
}

/** What to call the server something is on: a node by its name, the panel's own as people named it. */
export function useServerName(): (node: string | null | undefined) => string {
  const { t } = useTranslation("nodes");
  const { data } = useQuery(nodesQuery);
  const main = data?.main.label ?? t("main");
  return (node) => (node == null || node === MAIN_NODE ? main : node);
}

/** Every server that has joined, the panel's own first. Empty for a panel that has its own alone. */
export function useServers(): readonly PanelServerEntry[] {
  const { data } = useQuery(nodesQuery);
  const nameOf = useServerName();
  const nodes = data?.nodes.filter(({ status }) => status !== "waiting") ?? [];
  if (data === undefined || nodes.length === 0) {
    return [];
  }
  const { place, closed, services } = data.main;
  return [
    { key: MAIN_NODE, node: null, name: nameOf(null), place, closed, services },
    ...nodes.map((node) => ({
      key: node.name,
      node,
      name: node.name,
      place: node.place,
      closed: node.closed,
      services: node.services,
    })),
  ];
}

/** Whether something new can be put on a server right now, and why not. */
export function refusalOf({ node, closed }: PanelServerEntry): "away" | "outdated" | "closed" | null {
  if (node !== null && node.status !== "connected") {
    return "away";
  }
  if (node !== null && !node.current) {
    return "outdated";
  }
  return closed ? "closed" : null;
}
