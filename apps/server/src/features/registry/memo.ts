/** The last answer to each question, for as long as it is worth something. Whoever asks meanwhile shares it. */
export class Memo<T> {
  private readonly held = new Map<string, { until: number; answer: Promise<T> }>();

  constructor(
    private readonly keptMs: number,
    private readonly now: () => number,
  ) {}

  get(key: string, ask: () => Promise<T>): Promise<T> {
    const now = this.now();
    const known = this.held.get(key);
    if (known !== undefined && now < known.until) {
      return known.answer;
    }
    for (const [other, { until }] of this.held) {
      if (now >= until) {
        this.held.delete(other);
      }
    }
    const entry = { until: now + this.keptMs, answer: ask() };
    this.held.set(key, entry);
    // One that failed is worth nothing to the next to ask.
    entry.answer.catch(() => {
      if (this.held.get(key) === entry) {
        this.held.delete(key);
      }
    });
    return entry.answer;
  }

  forget(key: string): void {
    this.held.delete(key);
  }
}
