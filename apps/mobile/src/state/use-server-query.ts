import { type PanelApi, ROUTES, type RouteName } from "@opsifier/client";
import type { ActionEntry } from "@opsifier/contract";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { useCallback } from "react";
import { useT } from "../i18n/I18nProvider";
import { canCall } from "../lib/permissions";
import { describeError } from "../ui/describe-error";
import { showToast } from "../ui/kit/toast";
import { routes } from "../ui/navigation";
import { useServer } from "./ServerContext";

/** What a screen reads from its server. Its key starts with the server's: two panels never mix. */
export function useServerQuery<Answer>(
  key: readonly unknown[],
  read: (api: PanelApi, signal: AbortSignal) => Promise<Answer>,
  options: {
    enabled?: boolean;
    staleTime?: number;
    refetchInterval?: number | false | ((data: Answer | undefined) => number | false);
  } = {},
) {
  const { server, api } = useServer();
  const { refetchInterval, ...rest } = options;
  return useQuery({
    queryKey: [server.id, ...key],
    queryFn: ({ signal }) => read(api, signal),
    ...rest,
    ...(refetchInterval === undefined
      ? {}
      : {
          refetchInterval:
            typeof refetchInterval === "function"
              ? (query: { state: { data: Answer | undefined } }) => refetchInterval(query.state.data)
              : refetchInterval,
        }),
  });
}

/** Reads again what a change made old, by the keys given to `useServerQuery`. */
export function useRefresh(): (...keys: readonly (readonly unknown[])[]) => Promise<void> {
  const { server } = useServer();
  const queryClient = useQueryClient();
  return useCallback(
    async (...keys) => {
      await Promise.all(keys.map((key) => queryClient.invalidateQueries({ queryKey: [server.id, ...key] })));
    },
    [server.id, queryClient],
  );
}

/**
 * One change asked of the panel. What it makes old is read again once it is done, and a refusal is said
 * in the person's words, unless `onError` answers that the screen says it itself.
 */
export function useCall<Input, Answer>(
  send: (api: PanelApi, input: Input) => Promise<Answer>,
  options: {
    refresh?: readonly (readonly unknown[])[];
    /** What to say once it is done. */
    done?: string | ((answer: Answer, input: Input) => string);
    onDone?: (answer: Answer, input: Input) => void;
    /** True when the screen shows the error where it happened. */
    onError?: (error: unknown, input: Input) => boolean;
  } = {},
) {
  const { api } = useServer();
  const t = useT();
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (input: Input) => send(api, input),
    onSuccess: (answer, input) => {
      refresh(...(options.refresh ?? [])).catch(() => undefined);
      if (options.done !== undefined) {
        showToast(typeof options.done === "function" ? options.done(answer, input) : options.done);
      }
      options.onDone?.(answer, input);
    },
    onError: (error, input) => {
      if (options.onError?.(error, input) !== true) {
        showToast(describeError(error, t), "bad");
      }
    },
  });
}

/** Follows the Action a change started, on its own screen. */
export function useFollowAction(): (entry: Pick<ActionEntry, "id">) => void {
  const { server } = useServer();
  const router = useRouter();
  return useCallback((entry) => router.push(routes.action(server.id, entry.id)), [router, server.id]);
}

/** Whether the person signed in may make a call, by its name: the app only offers what would be accepted. */
export function useMay(): (route: RouteName, project?: string) => boolean {
  const { identity } = useServer();
  return useCallback(
    (route, project) => canCall(identity, ROUTES[route].method, ROUTES[route].path, project),
    [identity],
  );
}
