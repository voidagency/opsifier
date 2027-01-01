import { createHash } from "node:crypto";
import type { PanelEvent } from "../notifications/service";
import type { AlertBook } from "./book";
import type { Tell } from "./disks";

const MINUTE_MS = 60_000;
/** How many things one message names. */
const NAMED = 15;

export function duration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / MINUTE_MS));
  const [count, unit] =
    minutes < 90
      ? [minutes, "minute"]
      : minutes < 48 * 60
        ? [Math.round(minutes / 60), "hour"]
        : [Math.round(minutes / (24 * 60)), "day"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** What comes and goes is told of less and less. This says when the next word comes. */
export function withNext(book: AlertBook, id: string, body: string): string {
  const steady = book.steadyAfter(id);
  return steady === null
    ? body
    : `${body}\nIt comes and goes: the next message is for when it has held for ${duration(steady)}.`;
}

/** One thing about one server that is wrong or not, told by itself. */
export function watchOne(
  book: AlertBook,
  tell: Tell,
  about: {
    id: string;
    ok: boolean;
    lastsMs: number;
    name: PanelEvent["name"];
    wrong: { title: string; body: string };
    /** Null when there is nothing to say of it once it is over. */
    back: string | null;
  },
): void {
  const { id, ok, lastsMs, name, wrong, back } = about;
  if (ok) {
    const over = book.fine(id);
    if (over !== null && back !== null) {
      const body = `This lasted ${duration(over.lastedMs)}.`;
      tell({ id: `back:${id}:${over.since}`, name, title: back, body });
    }
  } else if (book.wrong(id, lastsMs)) {
    const body = withNext(book, id, wrong.body);
    tell({ id: `wrong:${id}:${book.since(id)}`, name, title: wrong.title, body });
    book.told(id);
  }
}

/** One line of a message about several things of the same kind, and what to say when it is alone. */
export interface Item {
  id: string;
  since: number;
  line: string;
  title: string;
  body: string;
}

/** The same trouble has the same name for as long as it lasts, so no channel hears of it twice. */
function eventId(kind: string, items: readonly Item[]): string {
  const about = items.map(({ id, since }) => `${id}@${since}`).join("\n");
  return `${kind}:${createHash("sha256").update(about).digest("hex").slice(0, 24)}`;
}

/** Everything of one kind that a look found, in one message. */
export function tellTogether(
  tell: Tell,
  kind: string,
  name: PanelEvent["name"],
  found: readonly Item[],
  title: (count: number) => string,
): void {
  const items = [...found].sort((a, b) => a.line.localeCompare(b.line));
  const [first] = items;
  if (first === undefined) {
    return;
  }
  const more = items.length - NAMED;
  const lines = items.slice(0, NAMED).map(({ line }) => line);
  tell({
    id: eventId(kind, items),
    name,
    title: items.length === 1 ? first.title : title(items.length),
    body: items.length === 1 ? first.body : [...lines, ...(more > 0 ? [`and ${more} more`] : [])].join("\n"),
  });
}
