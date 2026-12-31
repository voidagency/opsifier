import type { Readable } from "node:stream";

/** The next object of the list, with no other in it. Its strings can hold anything, so each is read to its end. */
const NEXT = /[\s,[]*(\{(?:[^"{}]|"(?:[^"\\]|\\.)*")*\})/y;
/** What is left past the last one, or all there is of a list with none. */
const END = /^\s*(?:\[?\s*\]|null)\s*$/;

/**
 * Goes through a list of plain objects as it arrives. Docker can answer with a million of them: read in one piece,
 * they would keep the panel from doing anything else, and take hundreds of megabytes.
 */
export async function eachOf<T>(answer: Readable, take: (item: T) => void): Promise<void> {
  answer.setEncoding("utf8");
  let text = "";
  for await (const chunk of answer) {
    text += chunk;
    let end = 0;
    NEXT.lastIndex = 0;
    for (let found = NEXT.exec(text); found !== null; found = NEXT.exec(text)) {
      end = NEXT.lastIndex;
      take(JSON.parse(found[1] as string) as T);
    }
    text = text.slice(end);
  }
  if (!END.test(text)) {
    throw new Error("Docker stopped before the end of its answer.");
  }
}
