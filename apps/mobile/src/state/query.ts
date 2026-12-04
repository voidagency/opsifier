import { focusManager, QueryClient, useQuery } from "@tanstack/react-query";
import { AppState } from "react-native";
import { statusOf } from "../lib/login";
import { serverStore } from "./storage";

/** A refusal is the panel's answer and will not change on its own: only failures to reach it are retried. */
function shouldRetry(failureCount: number, error: unknown): boolean {
  const status = statusOf(error);
  return failureCount < 2 && (status === undefined || status >= 500);
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: shouldRetry, staleTime: 5_000 },
    mutations: { retry: false },
  },
});

// Back from the background, what is on screen is fetched again: the panel moved on meanwhile.
focusManager.setEventListener((handleFocus) => {
  const subscription = AppState.addEventListener("change", (state) => handleFocus(state === "active"));
  return () => subscription.remove();
});

export const serversKey = ["servers"] as const;

export function useServers() {
  return useQuery({
    queryKey: serversKey,
    queryFn: () => serverStore.list(),
    staleTime: Number.POSITIVE_INFINITY,
  });
}
