import { setTimeout as sleep } from "node:timers/promises";

/**
 * Cuts what a node says into lines as it comes. One that is longer than any it could need is dropped, up to
 * its end: the next is read like any other.
 */
export class LineCutter {
  private rest = "";
  private dropping = false;

  constructor(private readonly maxChars: number) {}

  cut(text: string): string[] {
    const lines: string[] = [];
    const parts = text.split("\n");
    for (const [index, part] of parts.entries()) {
      if (!this.dropping) {
        this.rest += part;
        this.dropping = this.rest.length > this.maxChars;
      }
      const ends = index < parts.length - 1;
      if (ends && !this.dropping) {
        lines.push(this.rest);
      }
      if (ends || this.dropping) {
        this.rest = "";
      }
      if (ends) {
        this.dropping = false;
      }
    }
    return lines;
  }
}

/**
 * Lets this many through at once, then so many a second. What comes faster waits: the node is read no
 * further meanwhile, so it is the node that slows down, and nothing it said is lost.
 */
export class Pace {
  private left: number;
  private countedAt = performance.now();

  constructor(
    private readonly atOnce: number,
    private readonly perSecond: number,
  ) {
    this.left = atOnce;
  }

  /** Resolves when one more may go through. Rejects when `signal` aborts first. */
  async next(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const now = performance.now();
    this.left = Math.min(this.atOnce, this.left + ((now - this.countedAt) * this.perSecond) / 1000) - 1;
    this.countedAt = now;
    if (this.left < 0) {
      await sleep((-this.left * 1000) / this.perSecond, undefined, { signal });
    }
  }
}
