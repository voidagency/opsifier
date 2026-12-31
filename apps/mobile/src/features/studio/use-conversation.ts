import type { ServiceRef } from "@opsifier/client";
import type { StudioConversationStatus, StudioModel } from "@opsifier/contract";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { useServer } from "../../state/ServerContext";
import { type ConversationState, NOTHING_YET, withPage } from "./conversation-state";

/** While the agent works, its steps show within this. */
const BUSY_MS = 1_500;
/** At rest, someone else's message on the same conversation still shows within this. */
const QUIET_MS = 5_000;
const BUSY: ReadonlySet<StudioConversationStatus> = new Set(["running", "waiting", "unknown"]);

/**
 * Follows one conversation: its events as they come, oldest first, and what the agent is doing. Asks
 * often while the agent works and seldom when it rests, and not at all while its screen or the app is
 * out of sight; `refresh` asks at once, after a message, and `readModel` which model reads the next one now.
 */
export function useConversation({ project, service }: ServiceRef, id: string | null, inSight = true) {
  const { api } = useServer();
  // With the conversation it is of: the screen draws another one once before anything is asked about it.
  const [held, setHeld] = useState<{ id: string | null; state: ConversationState }>({
    id,
    state: NOTHING_YET,
  });
  const state = held.id === id ? held.state : NOTHING_YET;
  const wake = useRef<() => void>(() => undefined);
  const lastRead = useRef<string | null>(null);
  const watched = useRef(inSight);
  useEffect(() => {
    watched.current = inSight;
    if (inSight) {
      wake.current();
    }
  }, [inSight]);

  useEffect(() => {
    const setState = (change: (current: ConversationState) => ConversationState) =>
      setHeld((current) => ({ id, state: change(current.state) }));
    setState(() => NOTHING_YET);
    lastRead.current = null;
    if (id === null) {
      return;
    }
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
        const page = await api.studio.events({ project, service }, id, lastRead.current, controller.signal);
        if (stopped) {
          return;
        }
        lastRead.current = page.cursor;
        setState((current) => withPage(current, page));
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
  const readModel = useCallback(
    async (): Promise<StudioModel | null> =>
      id === null ? null : (await api.studio.events({ project, service }, id, lastRead.current)).model,
    [api, project, service, id],
  );
  return { ...state, refresh, readModel };
}
