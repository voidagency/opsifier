import type { StudioEvent, StudioEventPage, StudioModel } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { type ConversationState, NOTHING_YET, withPage } from "./conversation-state";

const own: StudioModel = { profile: "own", name: "Qwen3.6-27B", host: "10.0.0.5", private: true };
const event = (id: string): StudioEvent => ({
  id,
  timestamp: "2026-12-31T10:00:00",
  kind: "error",
  text: id,
});
const page = (more: Partial<StudioEventPage> = {}): StudioEventPage => ({
  items: [],
  cursor: null,
  status: "idle",
  title: null,
  model: own,
  more: false,
  asleep: false,
  ...more,
});
const after = (...pages: Partial<StudioEventPage>[]): ConversationState =>
  pages.map(page).reduce(withPage, NOTHING_YET);

describe("what is known of a conversation", () => {
  it("grows with each page, and holds no event twice", () => {
    const { events, loaded } = after(
      { items: [event("1"), event("2")] },
      { items: [event("2"), event("3")] },
    );
    expect(events.map(({ id }) => id)).toEqual(["1", "2", "3"]);
    expect(loaded).toBe(true);
  });

  it("keeps the title it had while the panel gives none", () => {
    expect(after({ title: "The home page" }, {}).title).toBe("The home page");
  });

  it("is not which model reads the next message, once the panel no longer says", () => {
    // Its agent server fell asleep, and an earlier panel has nothing to say of it then. Somebody can have given it
    // another model in the meantime.
    expect(after({}, { model: null, asleep: true })).toMatchObject({ model: null, asleep: true });
  });

  it("forgets what went wrong with the page before", () => {
    expect(withPage({ ...NOTHING_YET, error: new Error("No network") }, page()).error).toBeNull();
  });
});
