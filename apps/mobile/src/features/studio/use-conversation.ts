import type { ServiceRef } from "@opsifier/client";
import type { StudioConversationStatus, StudioEvent, StudioModel } from "@opsifier/contract";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { useServer } from "../../state/ServerContext";

/** While the agent works, its steps show within this. */
const BUSY_MS = 1_500;
/** At rest, someone else's message on the same conversation still shows within this. */
const QUIET_MS = 5_000;
const BUSY: ReadonlySet<StudioConversationStatus> = new Set(["running", "waiting", "unknown"]);

export interface ConversationState {
  events: StudioEvent[];
  status: StudioConversationStatus | null;
  title: string | null;
  model: StudioModel | null;
  error: unknown;
  loaded: boolean;
  /** The project's agent server sleeps: what shows is the panel's copy, until a message wakes it. */
  asleep: boolean;
}

const EMPTY: ConversationState = {
  events: [],
  status: null,
  title: null,
  model: null,
  error: null,
  loaded: false,
  asleep: false,
};

/**
 * Follows one conversation: its events as they come, oldest first, and what the agent is doing. Asks
 * often while the agent works and seldom when it rests, and not at all while its screen or the app is
 * out of sight; `refresh` asks at once, after a message.
 */
export function useConversation({ project, service }: ServiceRef, id: string | null, inSight = true) {
  const { api } = useServer();
  const [state, setState] = useState<ConversationState>(EMPTY);
  const wake = useRef<() => void>(() => undefined);
  const watched = useRef(inSight);
  useEffect(() => {
    watched.current = inSight;
    if (inSight) {
      wake.current();
    }
  }, [inSight]);

  useEffect(() => {
    setState(EMPTY);
    if (id === null) {
      return;
    }
    let cursor: string | null = null;
    let stopped = false;
    let inFlight = false;
    let again = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();

    const poll = async (): Promise<void> => {
      if (stopped || !watched.current || AppState.currentState === "background") {
        return;
      }
      if (inFlight) {
        again = true;
        return;
      }
      clearTimeout(timer);
      inFlight = true;
      let delay = QUIET_MS;
      try {
        const page = await api.studio.events({ project, service }, id, cursor, controller.signal);
        if (stopped) {
          return;
        }
        cursor = page.cursor;
        setState((current) => {
          const known = new Set(current.events.map((event) => event.id));
          return {
            events: [...current.events, ...page.items.filter((event) => !known.has(event.id))],
            status: page.status,
            title: page.title ?? current.title,
            model: page.model ?? current.model,
            error: null,
            loaded: true,
            asleep: page.asleep,
          };
        });
        // A long conversation reopened comes in pages: the next one is asked for at once.
        delay = page.more ? 0 : BUSY.has(page.status) || page.items.length > 0 ? BUSY_MS : QUIET_MS;
      } catch (error) {
        if (stopped) {
          return;
        }
        setState((current) => ({ ...current, error, loaded: true }));
      } finally {
        inFlight = false;
      }
      if (again) {
        again = false;
        void poll();
        return;
      }
      timer = setTimeout(() => void poll(), delay);
    };

    wake.current = () => void poll();
    void poll();
    const back = AppState.addEventListener("change", (now) => {
      if (now === "active") {
        void poll();
      }
    });
    return () => {
      stopped = true;
      clearTimeout(timer);
      controller.abort();
      back.remove();
      wake.current = () => undefined;
    };
  }, [api, project, service, id]);

  const refresh = useCallback(() => wake.current(), []);
  return { ...state, refresh };
}
