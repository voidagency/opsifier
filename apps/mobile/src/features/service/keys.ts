import type { ServiceRef } from "@opsifier/client";
import { useLocalSearchParams } from "expo-router";
import { useMemo } from "react";

/** One part of a service among what the app has read: `domains`, `scripts`… */
export const serviceKey = (part: string, target: ServiceRef) =>
  [part, target.project, target.service] as const;

/** The service the address of the screen is about. The same object as long as it is the same service. */
export function useServiceTarget(): ServiceRef {
  const params = useLocalSearchParams<{ project: string; service: string }>();
  const project = String(params.project);
  const service = String(params.service);
  return useMemo(() => ({ project, service }), [project, service]);
}
