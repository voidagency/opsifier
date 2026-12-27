import { type ActionEntry, type AttackWatch, actionEntry, attackWatch } from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { keyOn, pathOn } from "../nodes/chosen";

export const attackWatchKey = (node: string | null) => keyOn(node, ["attack-watch"]);

const isChanging = (watch: AttackWatch | undefined): boolean =>
  watch?.state === "starting" || watch?.state === "stopping";

export const attackWatchQuery = (node: string | null, days: number) =>
  queryOptions({
    queryKey: [...attackWatchKey(node), days],
    queryFn: ({ signal }) =>
      api.get(pathOn(node, "/attack-watch"), { query: { days }, schema: attackWatch, signal }),
    refetchInterval: ({ state }) => (isChanging(state.data) ? 2_000 : 30_000),
  });

export const switchAttackWatch = (node: string | null, enabled: boolean): Promise<ActionEntry> =>
  api.put(pathOn(node, "/attack-watch"), { body: { enabled }, schema: actionEntry });
