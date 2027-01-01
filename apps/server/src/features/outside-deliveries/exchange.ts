import { setTimeout as sleep } from "node:timers/promises";
import { OUTSIDE_SILENCE_SECONDS, type OutsideStepName } from "@opsifier/contract";

/** What a step is given: for those that put a version online, then for the one that reads the log. */
export type Word =
  | "version"
  | "previous"
  | "saved"
  | "from"
  | "until"
  | "marks"
  | "except"
  | "agent"
  | "path";

/** What the panel asks for: a step, how long it may take, and what it is given, one word and one value a line. */
export interface Job {
  id: string;
  step: OutsideStepName;
  seconds: number;
  /** With several values, a word is there as many times. */
  values: Partial<Record<Word, string | readonly string[]>>;
}

export interface Done {
  exitCode: number;
  /** The end of what it said. */
  output: string;
}

/** What a program says each time it asks: the last job it took, and how that ended when it has not told yet. */
export interface Turn {
  /** Which folder of which server asks. */
  who: string;
  known: string;
  done: Done | null;
}

/** Nobody came to take the job: nothing of it was done. */
export class NotThere extends Error {
  constructor() {
    super("The program on the server of this site did not come to ask.");
  }
}

/** It was taken, and nothing more was heard. Nobody can say how much of it was done. */
export class NoNews extends Error {
  constructor() {
    super("Nothing more was heard of the server of this site.");
  }
}

interface Waiting {
  job: Job;
  since: number;
  /** When it was first handed over. */
  takenAt: number | null;
  done: Done | null;
}

/** The steps that change nothing. */
const LOOKS: ReadonlySet<OutsideStepName> = new Set(["current", "logs"]);
const LOOK_MS = 500;
/** How long an answer gets to come back once a step has to be over: the program itself ends it when its time is up. */
const ANSWER_MS = 120_000;

interface Meeting {
  /** Who took the first job. All the others are for the same one. */
  who: string | null;
  /** The last job that was handed over. */
  taken: string | null;
  waiting: Waiting | null;
}

/** Only the one that took the first job gets the others. Started again, it has another name, but still knows that job. */
const isTheOne = ({ who, taken }: Meeting, turn: Turn): boolean =>
  who === null || who === turn.who || taken === turn.known;

/**
 * Where a delivery and the program that does it meet. The panel never calls: it lays a job here, which the program
 * finds the next time it asks, and waits for the answer it comes back with. None of it outlives the panel, and
 * neither does a delivery.
 */
export class Exchange {
  lookMs = LOOK_MS;
  /** The sites that have a delivery under way, whose programs stay to hear what is next. */
  private readonly open = new Map<string, Meeting>();
  /** Until when each program may be at the last step it was given: it asks for nothing meanwhile. */
  private readonly busyUntil = new Map<string, number>();

  constructor(
    private readonly now: () => number,
    /** Whether the panel is about to stop, and nobody will be there to hear an answer. */
    private readonly isStopping: () => boolean,
  ) {}

  begin(siteId: string): void {
    this.open.set(siteId, { who: null, taken: null, waiting: null });
  }

  end(siteId: string): void {
    this.open.delete(siteId);
  }

  isOpen(siteId: string): boolean {
    return this.open.has(siteId);
  }

  /** Whether a program that doesn't ask is at a step, be it one that was given up here since. */
  isBusy(siteId: string): boolean {
    return this.now() <= (this.busyUntil.get(siteId) ?? 0);
  }

  /** What is said before the first step of anything, which the program has to come for. */
  asking(siteId: string): string {
    return this.isBusy(siteId)
      ? "The program on its server is still at what it was asked before, and comes by once that is over."
      : "Asking the program on its server, which comes by once a minute.";
  }

  /**
   * Has one job done. `signal` gives it up, unless it was begun and does more than look: nobody can stop that over
   * there, and what it makes of the site is only known once it is over.
   */
  async have(siteId: string, job: Job, signal: AbortSignal | undefined): Promise<Done> {
    const meeting = this.open.get(siteId);
    if (meeting === undefined) {
      throw new Error("Nobody began with this site.");
    }
    const waiting: Waiting = { job, since: this.now(), takenAt: null, done: null };
    meeting.waiting = waiting;
    try {
      while (waiting.done === null) {
        if (waiting.takenAt === null || LOOKS.has(job.step)) {
          signal?.throwIfAborted();
        }
        if (this.isStopping()) {
          throw new Error("The panel is stopping.");
        }
        await sleep(this.lookMs);
        if (waiting.done !== null) {
          break;
        }
        const isLate = this.now() > waiting.since + OUTSIDE_SILENCE_SECONDS * 1000;
        if (waiting.takenAt === null && isLate && !this.isBusy(siteId)) {
          throw new NotThere();
        }
        if (waiting.takenAt !== null && this.now() > waiting.takenAt + job.seconds * 1000 + ANSWER_MS) {
          throw new NoNews();
        }
      }
      return waiting.done;
    } finally {
      meeting.waiting = null;
    }
  }

  /**
   * What a program that asks is told. A job it does not know of is handed over again, since the answer that held it
   * may never have reached it, and one it knows is not: it was begun.
   */
  turn(siteId: string, turn: Turn): string {
    const { who, known, done } = turn;
    this.busyUntil.delete(siteId);
    const meeting = this.open.get(siteId);
    if (meeting === undefined || !isTheOne(meeting, turn)) {
      return "rest\n";
    }
    if (meeting.who !== null) {
      meeting.who = who;
    }
    const { waiting } = meeting;
    if (waiting === null || waiting.done !== null) {
      return "wait\n";
    }
    const { job } = waiting;
    if (known !== job.id) {
      meeting.who = who;
      meeting.taken = job.id;
      waiting.takenAt ??= this.now();
      this.busyUntil.set(siteId, this.now() + job.seconds * 1000 + ANSWER_MS);
      return [
        `do ${job.id}`,
        `step ${job.step}`,
        `seconds ${job.seconds}`,
        ...Object.entries(job.values).flatMap(([name, value]) =>
          [value].flat().map((one) => `${name} ${one}`),
        ),
        "",
      ].join("\n");
    }
    if (done !== null) {
      waiting.done = done;
    }
    return "wait\n";
  }
}
