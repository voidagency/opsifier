/** The last answer to each question, for as long as it is worth something. Whoever asks meanwhile shares it. */
export class Memo<T> {
  private readonly held = new Map<string, { since: number; answer: Promise<T> }>();

  constructor(
    private readonly keptMs: number,
    private readonly now: () => number,
  ) {}

  /** With `withinMs`, for somebody to whom an older answer is worth nothing. */
  get(key: string, ask: () => Promise<T>, withinMs = this.keptMs): Promise<T> {
    const now = this.now();
    const known = this.held.get(key);
    if (known !== undefined && now - known.since < withinMs) {
      return known.answer;
    }
    for (const [other, { since }] of this.held) {
      if (now - since >= this.keptMs) {
        this.held.delete(other);
      }
    }
    const entry = { since: now, answer: ask() };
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
