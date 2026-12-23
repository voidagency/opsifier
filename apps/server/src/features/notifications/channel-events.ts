import { defaultNotificationEvents, type NotificationEvents, notificationEvents } from "@opsifier/contract";
import type { ChannelRow } from "./repo";

const isOn = (value: unknown): boolean =>
  value === true ||
  (typeof value === "object" && value !== null && "enabled" in value && value.enabled === true);

/**
 * What a channel asked to hear of. A kind of event that is newer than the channel is on, so that nobody
 * misses what this version began to watch, unless the channel was kept for one kind alone: one made for
 * disks goes on hearing of disks only.
 */
export function eventsOf({ events: stored }: Pick<ChannelRow, "events">): NotificationEvents {
  const events = notificationEvents.catch(defaultNotificationEvents).parse(stored);
  const known = Object.entries((stored ?? {}) as Record<string, unknown>);
  if (known.length < 2 || known.filter(([, value]) => isOn(value)).length !== 1) {
    return events;
  }
  const names = new Set(known.map(([name]) => name));
  const { diskUsage, ...others } = events;
  for (const name of Object.keys(others) as (keyof typeof others)[]) {
    others[name] &&= names.has(name);
  }
  return { ...others, diskUsage: { ...diskUsage, enabled: diskUsage.enabled && names.has("diskUsage") } };
}
