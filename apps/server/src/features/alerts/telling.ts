import type { PanelEvent } from "../notifications/service";
import type { AlertBook } from "./book";
import type { Tell } from "./disks";

const MINUTE_MS = 60_000;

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
