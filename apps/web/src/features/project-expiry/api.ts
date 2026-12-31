import {
  type CapacityGateSettings,
  capacityGateState,
  projectSummary,
  type SetProjectExpiryRequest,
} from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { keyOn, pathOn } from "../nodes/chosen";

const GATE_PATH = "/server/capacity-gate";

/** The limits of a node, or of the panel's own server with null. */
export const capacityGateQuery = (node: string | null) =>
  queryOptions({
    queryKey: keyOn(node, ["server", "capacity-gate"]),
    queryFn: ({ signal }) => api.get(pathOn(node, GATE_PATH), { schema: capacityGateState, signal }),
    refetchInterval: 30_000,
  });

export const projectExpiryApi = {
  set: (project: string, body: SetProjectExpiryRequest) =>
    api.put(`/projects/${project}/expiry`, { body, schema: projectSummary }),
  clear: (project: string) => api.delete(`/projects/${project}/expiry`, { schema: projectSummary }),
  saveGate: (node: string | null, body: CapacityGateSettings) =>
    api.put(pathOn(node, GATE_PATH), { body, schema: capacityGateState }),
};

/** The lengths offered when a project is made ephemeral, in days. */
export const EXPIRY_CHOICES = [1, 3, 7, 14, 30] as const;

const DAY_MS = 24 * 60 * 60_000;

export const expiresInDays = (days: number, now: number = Date.now()) =>
  new Date(now + days * DAY_MS).toISOString();

/** Within this, the date is close enough to stand out. */
export const SOON_MS = DAY_MS;

const UNTIL_STEPS: ReadonlyArray<readonly [Intl.RelativeTimeFormatUnit, number]> = [
  ["day", DAY_MS],
  ["hour", 60 * 60_000],
  ["minute", 60_000],
];

/** "in 7 days", rounded: a date set a week ahead still reads a week a minute later. */
export function formatUntil(iso: string, language: string, now: number = Date.now()): string {
  const ms = Date.parse(iso) - now;
  const formatter = new Intl.RelativeTimeFormat(language, { numeric: "auto" });
  for (const [unit, step] of UNTIL_STEPS) {
    if (Math.abs(ms) >= step || unit === "minute") {
      return formatter.format(Math.round(ms / step), unit);
    }
  }
  return formatter.format(0, "minute");
}
