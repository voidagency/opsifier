import { type PanelApi, PanelClient, panelApi } from "@opsifier/client";
import type { CallerIdentity } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { RealtimeClient, realtimeUrl } from "../lib/realtime";
import type { ServerRecord } from "../lib/servers";
import { serversKey } from "./query";
import { serverStore } from "./storage";

interface ServerValue {
  server: ServerRecord;
  api: PanelApi;
  /** For the calls `panelApi` has no name for: monitoring, the panel's version. */
  client: PanelClient;
  realtime: RealtimeClient;
  identity: CallerIdentity | undefined;
}

type ServerState =
  | { kind: "loading" }
  | { kind: "missing" }
  | { kind: "signed-out"; server: ServerRecord }
  | { kind: "ready"; value: ServerValue };

const ServerContext = createContext<ServerValue | null>(null);

/**
 * Everything a server's screens share: its record, a client holding its session, one live connection,
 * and who the panel says is asking. A refusal for an ended session anywhere signs the server out here.
 */
export function useServerState(id: string): ServerState {
  const queryClient = useQueryClient();
  // The session the panel turned down: kept until a new one replaces it, so no screen uses it meanwhile.
  const [endedToken, setEndedToken] = useState<string | null>(null);

  const record = useQuery({
    queryKey: ["server", id],
    queryFn: async () => (await serverStore.get(id)) ?? null,
  });
  const token = useQuery({
    queryKey: ["token", id],
    queryFn: () => serverStore.token(id),
    staleTime: Number.POSITIVE_INFINITY,
  });

  const endSession = useCallback(
    (session: string) => {
      setEndedToken(session);
      serverStore
        .forgetSession(id)
        .then(() => queryClient.invalidateQueries({ queryKey: ["token", id] }))
        .catch(() => undefined);
    },
    [id, queryClient],
  );

  const value = useMemo(() => {
    const server = record.data;
    const session = token.data;
    if (server === undefined || server === null || session === undefined || session === null) {
      return null;
    }
    if (session === endedToken) {
      return null;
    }
    const end = () => endSession(session);
    const send: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (response.status === 401) {
        end();
      }
      return response;
    };
    const client = new PanelClient({ url: new URL(server.origin), apiKey: session, scheme: "Session" }, send);
    const realtime = new RealtimeClient({ url: realtimeUrl(server.origin), token: session });
    realtime.onSessionEnded(end);
    return { server, client, api: panelApi(client), realtime };
  }, [record.data, token.data, endedToken, endSession]);

  useEffect(() => () => value?.realtime.disconnect(), [value]);

  useEffect(() => {
    if (value !== null) {
      serverStore
        .touch(id)
        .then(() => queryClient.invalidateQueries({ queryKey: serversKey }))
        .catch(() => undefined);
    }
  }, [id, value, queryClient]);

  const identity = useQuery({
    queryKey: [id, "identity"],
    queryFn: () => (value as NonNullable<typeof value>).api.identity(),
    enabled: value !== null,
    staleTime: 60_000,
  });

  if (record.isPending || token.isPending) {
    return { kind: "loading" };
  }
  if (record.data === null || record.data === undefined) {
    return { kind: "missing" };
  }
  if (value === null) {
    return { kind: "signed-out", server: record.data };
  }
  return { kind: "ready", value: { ...value, identity: identity.data } };
}

export function ServerProvider({ value, children }: { value: ServerValue; children: ReactNode }) {
  return <ServerContext.Provider value={value}>{children}</ServerContext.Provider>;
}

export function useServer(): ServerValue {
  const value = useContext(ServerContext);
  if (value === null) {
    throw new Error("useServer outside a server's screens");
  }
  return value;
}

/** Listens to one of the panel's topics while the screen is mounted. */
export function useTopic<T>(topic: string | null, handler: (payload: T) => void): void {
  const { realtime } = useServer();
  const latest = useRef(handler);
  useEffect(() => {
    latest.current = handler;
  });
  useEffect(() => {
    if (topic === null) {
      return;
    }
    return realtime.subscribe<T>(topic, (payload) => latest.current(payload));
  }, [realtime, topic]);
}

/** Refetches the given queries at most once a second while the panel reports changes. */
export function useThrottledInvalidate(keys: readonly (readonly unknown[])[]): () => void {
  const queryClient = useQueryClient();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(keys);
  latest.current = keys;
  useEffect(
    () => () => {
      if (timer.current !== null) {
        clearTimeout(timer.current);
      }
    },
    [],
  );
  return useCallback(() => {
    if (timer.current !== null) {
      return;
    }
    timer.current = setTimeout(() => {
      timer.current = null;
      for (const queryKey of latest.current) {
        queryClient.invalidateQueries({ queryKey: [...queryKey] }).catch(() => undefined);
      }
    }, 1000);
  }, [queryClient]);
}
