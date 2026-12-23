import { MAIN_NODE, type ManagedNode, nodeTopic } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { nodesQuery } from "./api";

const storageKey = "opsifier.node";
/** Said out loud in a tab, so that it doesn't start again from what another one chose since. */
const EVERY = "all";
const listeners = new Set<() => void>();

/** What this tab shows, else the last choice made in this browser, which is where a new tab starts. */
function read(): string | null {
  try {
    const here = sessionStorage.getItem(storageKey);
    return here === EVERY ? null : (here ?? localStorage.getItem(storageKey));
  } catch {
    return null;
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Shows one server on every page of this tab, or all of them with null. */
export function chooseNode(node: string | null): void {
  try {
    sessionStorage.setItem(storageKey, node ?? EVERY);
    if (node === null) {
      localStorage.removeItem(storageKey);
    } else {
      localStorage.setItem(storageKey, node);
    }
  } catch {
    // Storage can be blocked: the pages then go on showing every server.
  }
  for (const listener of listeners) {
    listener();
  }
}

/** The nodes that have joined, by name. Empty for a panel that has its own server alone. */
export function useNodes(): readonly ManagedNode[] {
  const { data } = useQuery(nodesQuery);
  return data?.nodes.filter(({ status }) => status !== "waiting") ?? [];
}

const isServer = (nodes: readonly ManagedNode[], name: string): boolean =>
  nodes.some((node) => node.name === name) || (name === MAIN_NODE && nodes.length > 0);

/** The server the lists are narrowed to: a node by its name, `main` for the panel's own, null for all. */
export function useChosenNode(): string | null {
  const stored = useSyncExternalStore(subscribe, read);
  const { data, isError } = useQuery(nodesQuery);
  if (stored === null || data === undefined) {
    // Without the list there is no way to change a choice, so none is held to.
    return isError ? null : stored;
  }
  // A choice that names no server any more hides nothing.
  return isServer(data.nodes, stored) ? stored : null;
}

/**
 * Keeps the server shown in the address, so that a link opens on the same one and two tabs can each have
 * theirs. The address leads: following a link, or going back, shows the server it names.
 */
export function useServerInAddress(): void {
  const navigate = useNavigate();
  const { server: inAddress } = useSearch({ strict: false });
  const { data } = useQuery(nodesQuery);
  const chosen = useChosenNode();
  const followed = useRef<string | undefined>(undefined);
  const nodes = data?.nodes;

  useEffect(() => {
    if (nodes === undefined) {
      return;
    }
    const moved = inAddress !== followed.current;
    followed.current = inAddress;
    if (moved && inAddress !== undefined && inAddress !== chosen && isServer(nodes, inAddress)) {
      chooseNode(inAddress);
      return;
    }
    if (inAddress !== (chosen ?? undefined)) {
      void navigate({
        to: ".",
        search: ((search: object) => ({ ...search, server: chosen ?? undefined })) as never,
        hash: true,
        replace: true,
      });
    }
  }, [inAddress, chosen, nodes, navigate]);
}

/** The node a page about one server is about, or null for the panel's own, which is also what "all" shows. */
export function useServerNode(): string | null {
  const chosen = useChosenNode();
  return chosen === MAIN_NODE ? null : chosen;
}

/** That same node when nothing can be read from it right now. */
export function useNodeAway(): string | null {
  const node = useServerNode();
  const status = useNodes().find(({ name }) => name === node)?.status;
  return status === "unreachable" || status === "blocked" ? node : null;
}

/** Whether something is on the server the lists are narrowed to. */
export const isShown = (chosen: string | null, node: string | null | undefined): boolean =>
  chosen === null || (node ?? MAIN_NODE) === chosen;

/** The address of a page about one server, for a node or for the panel's own with null. */
export const pathOn = (node: string | null, path: string): string =>
  node === null ? path : `/nodes/${node}${path}`;

/** What such a page is cached under. */
export const keyOn = (node: string | null, key: readonly unknown[]): readonly unknown[] =>
  node === null ? key : ["node", node, ...key];

/** A live topic about one server. */
export const topicOn = (node: string | null, topic: string): string =>
  node === null ? topic : nodeTopic(node, topic);
