import type { DeliveryRow } from "./repo";
import type { OutgoingMessage } from "./senders";

/** An event on its way to a channel. */
export type Delivery = Pick<
  DeliveryRow,
  "id" | "eventId" | "event" | "title" | "body" | "attempts" | "dueAt" | "createdAt"
>;

/** Past this, a message says when what it tells of happened: it may no longer be so. */
const LATE_MS = 10 * 60_000;
/** Kinds that need somebody now, read before the rest. */
const URGENT: ReadonlySet<string> = new Set(["serviceDown", "serverUnreachable", "diskUsage"]);
/** How much a message that gathers several holds, in characters. Discord and Telegram cut a longer one. */
const ROOM: Readonly<Record<string, number>> = { discord: 1700, telegram: 3700 };
const DEFAULT_ROOM = 12_000;
/** What each of them can count on, however many there are. */
const LEAST_SHARE = 200;

const PLANNED = 2;
const rank = ({ event, dueAt }: Delivery): number => (dueAt !== null ? PLANNED : URGENT.has(event) ? 0 : 1);

const isLate = ({ dueAt, createdAt }: Delivery, now: number): boolean =>
  now - (dueAt ?? createdAt).getTime() >= LATE_MS;

const when = (at: Date): string => `${at.toISOString().slice(0, 16).replace("T", " at ")} UTC`;

const lines = (...parts: readonly string[]): string => parts.filter((part) => part !== "").join("\n");

/** The same thing over and over, such as a service deployed five times, is one, with the date of the last. */
interface Thing extends Delivery {
  times: number;
}

function thingsIn(deliveries: readonly Delivery[]): Thing[] {
  const things = new Map<string, Thing>();
  for (const delivery of deliveries) {
    const about = JSON.stringify([delivery.event, delivery.title, delivery.body]);
    const known = things.get(about);
    things.set(about, {
      ...(known ?? delivery),
      createdAt: delivery.createdAt,
      times: (known?.times ?? 0) + 1,
    });
  }
  return [...things.values()];
}

/** The title of one among others, with how many times it was and, when it is told late, when. */
function named(thing: Thing, now: number): string {
  const { title, times, createdAt } = thing;
  const on = isLate(thing, now) ? `${times > 1 ? "the last on " : ""}${when(createdAt)}` : "";
  const notes = [times > 1 ? `${times} times` : "", on].filter((note) => note !== "");
  return notes.length === 0 ? title : `${title} (${notes.join(", ")})`;
}

/** Its body, without the line by which a deployment says its own name: among others, its title is enough. */
function reasonOf({ title, body }: Thing): string {
  const [name = "", ...rest] = body.split("\n");
  return title.startsWith(`${name.replace(/^Deploy /, "Deployment of ")} `) ? rest.join("\n") : body;
}

function alone(thing: Thing, now: number): OutgoingMessage {
  const { eventId, event, title, body, attempts, createdAt, times } = thing;
  const why = attempts > 0 ? "this channel could not be reached since" : "the panel was away since";
  const what = times > 1 ? "the last was" : "this was";
  return {
    eventId,
    event,
    title: times > 1 ? `${title}, ${times} times` : title,
    body: isLate(thing, now) ? lines(body, `Told late: ${what} on ${when(createdAt)}, and ${why}.`) : body,
    at: createdAt.toISOString(),
  };
}

/**
 * Everything a channel has to hear of at this moment, in one message: what needs somebody first, what
 * went as planned last, and what several share, a title or a reason, said once.
 */
export function messageOf(
  deliveries: readonly Delivery[],
  channelType: string,
  now: number,
): OutgoingMessage {
  const sorted = thingsIn(
    [...deliveries].sort((a, b) => rank(a) - rank(b) || a.createdAt.getTime() - b.createdAt.getTime()),
  );
  const [first, ...others] = sorted;
  if (first === undefined) {
    throw new Error("A message needs something to say.");
  }
  if (others.length === 0) {
    return alone(first, now);
  }

  const room = ROOM[channelType] ?? DEFAULT_ROOM;
  // A long one leaves some room for the others.
  const share = Math.max(LEAST_SHARE, Math.floor(room / sorted.length));
  const blocks: Array<{ titles: string[]; body: string }> = [];
  let used = 0;
  let told = 0;
  for (const item of sorted) {
    const title = named(item, now);
    const reason = reasonOf(item);
    const body = reason.length > share ? `${reason.slice(0, share).trimEnd()}…` : reason;
    const same = blocks.find((block) => block.body === body);
    const size = title.length + 2 + (same === undefined ? body.length + 2 : 0);
    if (told > 0 && used + size > room) {
      break;
    }
    used += size;
    told += 1;
    if (same === undefined) {
      blocks.push({ titles: [title], body });
    } else {
      same.titles.push(title);
    }
  }
  const left = sorted.length - told;
  // What went as planned is no reason to make an alert look like several.
  const more = rank(first) === PLANNED ? others.length : others.filter((item) => rank(item) < PLANNED).length;
  return {
    eventId: first.eventId,
    event: first.event,
    title: more === 0 ? first.title : `${first.title}, and ${more} more`,
    body: [
      ...blocks.map(({ titles, body }) => lines(...titles, body)),
      ...(left > 0 ? [`And ${left} more, listed under Settings, Notifications.`] : []),
      ...(sorted.some((item) => isLate(item, now))
        ? ["What has a date is told late: the panel or this channel was away."]
        : []),
    ].join("\n\n"),
    at: new Date(now).toISOString(),
  };
}
