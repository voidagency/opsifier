function untilDone(previous: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject) => {
    const stop = (): void => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    void previous.then(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    });
  });
}

/**
 * Work that must not run twice at once on a server, whichever service asks for it: the first to come is
 * the first served. What is cancelled while it waits leaves its place at once.
 */
export class Lane {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;

  async run<T>(signal: AbortSignal, onWait: () => void, work: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release = (): void => undefined;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tail = previous.then(() => mine);
    if (this.pending > 0) {
      onWait();
    }
    this.pending += 1;
    try {
      await untilDone(previous, signal);
      return await work();
    } finally {
      this.pending -= 1;
      release();
    }
  }
}
