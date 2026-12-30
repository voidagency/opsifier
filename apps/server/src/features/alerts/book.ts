import type { AppDeps } from "../../core/context";
import { deleteAlert, listAlerts, saveAlert } from "./repo";

const HOUR_MS = 60 * 60_000;
/** What comes and goes is one trouble, told once: it is over when it has been fine for this long. */
const OVER_AFTER_MS = 2 * 60_000;
/**
 * One that was over and starts again within the hour is told once more. It then has to be fine for an
 * hour before it is over, and twice as long the next time: a service that falls every few minutes must
 * not send a message each time, all night long.
 */
const STEADY_MS = HOUR_MS;
const STEADY_AT_MOST_MS = 4 * HOUR_MS;
/** Each look takes what it takes, so the one that is due can come a little early. */
const GIVE_OR_TAKE_MS = 10_000;

interface Entry {
  since: number;
  toldAt: number | null;
  /** Since when it has been fine again, while that may not last. */
  fineSince: number | null;
  /** How long it has to be fine to be over. */
  overAfterMs: number;
}

const FIRST_TIME = { toldAt: null, fineSince: null, overAfterMs: OVER_AFTER_MS };

/**
 * What is wrong, since when, and whether anybody was told. Written down so that a panel that restarts says
 * nothing twice, and held in memory first: on a full disk nothing can be written, which is no reason to
 * say the same thing every minute.
 */
export class AlertBook {
  private readonly entries = new Map<string, Entry>();
  private readonly spokenOf = new Set<string>();
  /** What was told and is over: when that was, and how long it had to be fine for that. */
  private readonly over = new Map<string, { at: number; overAfterMs: number }>();

  constructor(private readonly deps: Pick<AppDeps, "db" | "now" | "logger">) {
    for (const { id, since, toldAt } of listAlerts(deps.db)) {
      this.entries.set(id, {
        ...FIRST_TIME,
        since: since.getTime(),
        toldAt: toldAt?.getTime() ?? null,
      });
    }
  }

  /** This is wrong at this moment. True once it has been for `lastsMs` and nobody was told. */
  wrong(id: string, lastsMs: number): boolean {
    this.spokenOf.add(id);
    const known = this.entries.get(id);
    const entry = known ?? { ...FIRST_TIME, since: this.deps.now(), overAfterMs: this.overAfter(id) };
    entry.fineSince = null;
    if (known === undefined) {
      this.entries.set(id, entry);
      this.save(id, entry);
    }
    return entry.toldAt === null && this.deps.now() - entry.since >= lastsMs - GIVE_OR_TAKE_MS;
  }

  /** This is fine at this moment. Once that lasts, says how long it was wrong if people were told so. */
  fine(id: string): { since: number; lastedMs: number } | null {
    const entry = this.entries.get(id);
    if (entry === undefined) {
      return null;
    }
    this.spokenOf.add(id);
    entry.fineSince ??= this.deps.now();
    const { since, toldAt, fineSince, overAfterMs } = entry;
    // Nobody was told: there is nothing to be careful of.
    const enough = toldAt === null ? OVER_AFTER_MS : overAfterMs;
    if (this.deps.now() - fineSince < enough - GIVE_OR_TAKE_MS) {
      return null;
    }
    this.forget(id);
    if (toldAt === null) {
      return null;
    }
    this.over.set(id, { at: this.deps.now(), overAfterMs });
    return { since, lastedMs: fineSince - since };
  }

  /** How long one that starts to be wrong now will have to be fine to be over. */
  private overAfter(id: string): number {
    const before = this.over.get(id);
    if (before === undefined || this.deps.now() - before.at > Math.max(STEADY_MS, before.overAfterMs)) {
      return OVER_AFTER_MS;
    }
    return Math.min(STEADY_AT_MOST_MS, Math.max(STEADY_MS, before.overAfterMs * 2));
  }

  /** For one that comes and goes, how long it has to be fine before anybody hears of it again. */
  steadyAfter(id: string): number | null {
    const { overAfterMs } = this.entries.get(id) ?? FIRST_TIME;
    return overAfterMs > OVER_AFTER_MS ? overAfterMs : null;
  }

  /** What is held to be wrong, of everything whose name begins this way. */
  known(prefix: string): string[] {
    return [...this.entries.keys()].filter((id) => id.startsWith(prefix));
  }

  /** Nobody can say at this moment: it stays as it is. */
  keep(id: string): void {
    this.spokenOf.add(id);
  }

  /** The same for everything whose name begins this way, except what somebody could say of. */
  keepAll(prefix: string, except: ReadonlySet<string> = new Set()): void {
    for (const id of this.entries.keys()) {
      if (id.startsWith(prefix) && !except.has(id)) {
        this.keep(id);
      }
    }
  }

  told(id: string): void {
    const entry = this.entries.get(id);
    if (entry !== undefined) {
      entry.toldAt = this.deps.now();
      this.save(id, entry);
    }
  }

  since(id: string): number {
    return this.entries.get(id)?.since ?? this.deps.now();
  }

  /** The end of a look at everything: what was not spoken of has gone, and nobody has to hear of it. */
  close(): void {
    for (const id of [...this.entries.keys()]) {
      if (!this.spokenOf.has(id)) {
        this.forget(id);
      }
    }
    this.spokenOf.clear();
  }

  private forget(id: string): void {
    this.entries.delete(id);
    this.write(() => deleteAlert(this.deps.db, id));
  }

  private save(id: string, { since, toldAt }: Entry): void {
    this.write(() =>
      saveAlert(this.deps.db, {
        id,
        since: new Date(since),
        toldAt: toldAt === null ? null : new Date(toldAt),
      }),
    );
  }

  private write(work: () => void): void {
    try {
      work();
    } catch (error) {
      this.deps.logger.warn({ err: error }, "Could not write down what is wrong");
    }
  }
}
