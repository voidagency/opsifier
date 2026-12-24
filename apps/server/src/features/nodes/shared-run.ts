/**
 * Work that several ask for at once. Each of them gets a run that began after they asked, and all who ask
 * while one is under way share the next: however many wait, and however long a run takes, there are never
 * more than two.
 */
export class SharedRun {
  private running: Promise<void> | null = null;
  private next: Promise<void> | null = null;

  constructor(private readonly work: () => Promise<void>) {}

  run(): Promise<void> {
    if (this.running === null) {
      this.running = this.work().finally(() => {
        this.running = null;
      });
      return this.running;
    }
    this.next ??= this.running
      .catch(() => {})
      .then(() => {
        this.next = null;
        return this.run();
      });
    return this.next;
  }

  /** Resolves once nothing asked for up to now is left to do, however it went. */
  async idle(): Promise<void> {
    await (this.next ?? this.running)?.catch(() => {});
  }
}
