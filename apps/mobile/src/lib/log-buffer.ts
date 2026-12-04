import type { LogFeedState, ServiceLogEvent, ServiceLogLine } from "@opsifier/contract";

export interface LiveLog {
  feed: string | null;
  state: LogFeedState;
  lines: ServiceLogLine[];
}

export const emptyLiveLog: LiveLog = { feed: null, state: "connecting", lines: [] };

/** A phone keeps the latest lines only: enough to see what happens, little enough to scroll smoothly. */
export const LIVE_LIMIT = 1000;

/**
 * Folds one frame of a `service-logs:` topic into what the screen shows. A snapshot starts over; lines
 * of another feed than the current one (an older subscription) are dropped, and so are lines already
 * shown, by their number.
 */
export function applyLogEvent(log: LiveLog, event: ServiceLogEvent, limit = LIVE_LIMIT): LiveLog {
  if (event.kind === "snapshot") {
    return { feed: event.feed, state: event.state, lines: event.lines.slice(-limit) };
  }
  if (log.feed !== null && event.feed !== log.feed) {
    return log;
  }
  if (event.kind === "state") {
    return { ...log, feed: event.feed, state: event.state };
  }
  const last = log.lines.at(-1)?.seq ?? -1;
  const fresh = event.lines.filter((line) => line.seq > last);
  if (fresh.length === 0) {
    return log;
  }
  return { ...log, feed: event.feed, state: "streaming", lines: [...log.lines, ...fresh].slice(-limit) };
}

/** Lines of an action's log, numbered from 1, joined with what the stream adds after `logSeq`. */
export function appendActionLog(
  log: { text: string; seq: number },
  event: { seq: number; line: string },
): { text: string; seq: number } {
  if (event.seq <= log.seq) {
    return log;
  }
  return { text: log.text === "" ? event.line : `${log.text}\n${event.line}`, seq: event.seq };
}

/** The end of a long text, so a phone renders a log of megabytes without freezing. */
export function tailLines(text: string, count: number): { text: string; cut: boolean } {
  let index = text.length;
  for (let found = 0; found < count; found += 1) {
    index = text.lastIndexOf("\n", index - 1);
    if (index <= 0) {
      return { text, cut: false };
    }
  }
  return { text: text.slice(index + 1), cut: true };
}
