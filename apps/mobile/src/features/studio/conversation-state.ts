import type { StudioConversationStatus, StudioEvent, StudioEventPage, StudioModel } from "@opsifier/contract";

export interface ConversationState {
  events: StudioEvent[];
  status: StudioConversationStatus | null;
  title: string | null;
  /** Which model reads the next message, by the panel's last word. Null when it doesn't say. */
  model: StudioModel | null;
  error: unknown;
  loaded: boolean;
  /** The project's agent server sleeps: what shows is the panel's copy, until a message wakes it. */
  asleep: boolean;
}

export const NOTHING_YET: ConversationState = {
  events: [],
  status: null,
  title: null,
  model: null,
  error: null,
  loaded: false,
  asleep: false,
};

/** What is known of a conversation once a page of what came next has been read. */
export function withPage(current: ConversationState, page: StudioEventPage): ConversationState {
  const known = new Set(current.events.map((event) => event.id));
  return {
    events: [...current.events, ...page.items.filter((event) => !known.has(event.id))],
    status: page.status,
    title: page.title ?? current.title,
    // Not the one known before: somebody can have given the conversation another since, and nobody would say so.
    model: page.model,
    error: null,
    loaded: true,
    asleep: page.asleep,
  };
}
