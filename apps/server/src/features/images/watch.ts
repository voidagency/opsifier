import { isSshRemote } from "@opsifier/contract";
import { currentSource } from "../../core/actions/source";
import type { AppDeps } from "../../core/context";
import { AppError, conflict } from "../../core/errors";
import { type Asked, type News, NO_NEWS, SOMETHING, takeNews, tellNews } from "./news";
import { readFor } from "./reading";
import { findImageById, type ImageRow, listImages, listTroubles, updateImageRow } from "./repo";
import { readRefs, sourceKey } from "./source";
import { hostOf, isOfTheHost } from "./troubles";

/** Each repository is read this often, which is all it takes to miss nothing: no Git host has to help. */
const ROUND_MS = 5 * 60_000;
/** The readings of a round are spread over it, a few at each of these. */
const TICK_MS = 15_000;
/** How many repositories are read at the same time, whoever asked. */
const AT_ONCE = 3;

/** Whether what the rules of an image take is built by itself: the panel looks regularly, or is told. */
export const isFollowed = ({ watch, signal, source }: ImageRow): boolean =>
  watch || (signal !== null && signal.repository === sourceKey(source));

/** What a repository is read with. Images that have it in common share each reading. */
const readerOf = ({ source, sshKey }: ImageRow): string =>
  source.type === "github"
    ? `github ${sourceKey(source)}`
    : `git ${source.url} ${isSshRemote(source.url) ? (sshKey?.publicKey ?? "") : ""}`;

/** One that waits for a signal is still read once, so that the first push is told from what was there. */
const isRead = (image: ImageRow): boolean =>
  image.watch || (isFollowed(image) && image.knownRepository !== sourceKey(image.source));

type Found = ReadonlyMap<string, News>;

interface Look {
  done: Promise<Found>;
  /** The one after it, for whoever asked while it was already reading. */
  next: { asked: Asked; done: Promise<Found> } | null;
}

/**
 * Looks at the repositories of images and has built what is new there. A regular look finds everything by
 * itself, and a signal from a Git host only makes it come sooner: both read the repository and compare, so
 * what one has seen the other finds nothing new in.
 */
export class RepositoryWatch {
  private timer: NodeJS.Timeout | undefined;
  private ending = new AbortController();
  private readonly looks = new Map<string, Look>();
  private reading = 0;
  private readonly inLine: Array<() => void> = [];

  constructor(private readonly deps: AppDeps) {}

  start(): void {
    this.ending = new AbortController();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.ending.abort(new Error("The panel is shutting down."));
  }

  /** Reads what is due: all that never was, and a share of the others. Settles once that is done. */
  async tick(): Promise<void> {
    const { deps } = this;
    if (deps.actions.isStopping()) {
      return;
    }
    const groups = new Map<string, ImageRow[]>();
    for (const image of listImages(deps.db).filter(isFollowed)) {
      const key = readerOf(image);
      groups.set(key, [...(groups.get(key) ?? []), image]);
    }
    const closed = new Set(
      listTroubles(deps.db)
        .filter(({ kind }) => kind === "host")
        .map(({ subject }) => subject),
    );
    const now = deps.now();
    const never: string[] = [];
    const due: Array<{ key: string; since: number }> = [];
    for (const [key, images] of groups) {
      const times = images.filter(isRead).map(({ watchedAt }) => watchedAt?.getTime() ?? 0);
      // Whether its host works again is looked at once for all of them.
      const held = images.every(
        ({ source, repositoryProblem }) => isOfTheHost(repositoryProblem) && closed.has(hostOf(source)),
      );
      if (times.length === 0 || held || this.looks.has(key)) {
        continue;
      }
      const since = Math.min(...times);
      if (since === 0) {
        never.push(key);
      } else if (Math.abs(now - since) >= ROUND_MS) {
        due.push({ key, since });
      }
    }
    const share = Math.ceil(groups.size / (ROUND_MS / TICK_MS));
    const longest = due.sort((one, other) => one.since - other.since).slice(0, share);
    await Promise.all(
      [...never, ...longest.map(({ key }) => key)].map((key) =>
        this.look(key, { by: { origin: "system" }, pushed: new Map() }).catch(this.report),
      ),
    );
  }

  /** For somebody who doesn't want to wait for the next one. Fails with the reason when it can't be read. */
  async now(image: ImageRow): Promise<News> {
    if (!isFollowed(image)) {
      throw conflict(
        "image_not_followed",
        "This image doesn't follow its repository. An administrator can have it do so, in its settings.",
      );
    }
    const asked: Asked = { by: currentSource() ?? { origin: "system" }, pushed: new Map() };
    return (await this.look(readerOf(image), asked)).get(image.id) ?? NO_NEWS;
  }

  /** A Git host says that something was pushed. It is not kept waiting for what comes of it. */
  heard(image: ImageRow, pushed: { ref: string | null; login: string | null }): void {
    void this.look(readerOf(image), {
      by: { origin: "webhook" },
      pushed: new Map([[pushed.ref ?? SOMETHING, pushed.login]]),
    }).catch(this.report);
  }

  /** What can't be read is written with its images. Anything else is a fault of the panel's own. */
  private readonly report = (error: unknown): void => {
    if (!(error instanceof AppError) && !this.ending.signal.aborted) {
      this.deps.logger.error({ err: error }, "Could not look at the repository of an image");
    }
  };

  /**
   * One reading at a time for each repository, so that an older answer never comes after a newer one. Asked
   * for while it is under way, it is done once more: what was just pushed may not be in the first.
   */
  private look(key: string, asked: Asked): Promise<Found> {
    const under = this.looks.get(key);
    if (under === undefined) {
      const done = this.read(key, asked).finally(() => this.looks.delete(key));
      this.looks.set(key, { done, next: null });
      return done;
    }
    if (under.next === null) {
      const together: Asked = { by: asked.by, pushed: new Map(asked.pushed) };
      const again = () => this.look(key, together);
      under.next = { asked: together, done: under.done.then(again, again) };
    } else {
      for (const [ref, login] of asked.pushed) {
        under.next.asked.pushed.set(ref, login);
      }
    }
    return under.next.done;
  }

  private async read(key: string, asked: Asked): Promise<Found> {
    const { deps } = this;
    const { signal } = this.ending;
    const free = await this.turn();
    let images: ImageRow[] = [];
    try {
      signal.throwIfAborted();
      images = listImages(deps.db).filter((image) => isFollowed(image) && readerOf(image) === key);
      const [first, ...others] = images;
      if (first === undefined) {
        return new Map();
      }
      const { refs } = await readFor(deps, [first, ...others], (remote) =>
        readRefs(deps, remote, { signal }),
      );
      signal.throwIfAborted();
      const read = this.still(images, key).map((image) => ({
        image,
        news: takeNews(deps, image, refs, asked),
      }));
      tellNews(deps, read);
      return new Map(read.map(({ image, news }) => [image.id, news]));
    } finally {
      free();
      if (!signal.aborted) {
        const watchedAt = new Date(deps.now());
        for (const { id } of this.still(images, key)) {
          updateImageRow(deps.db, id, { watchedAt });
        }
      }
    }
  }

  /** Those that are read this way at this moment, as they are now: a reading takes a while. */
  private still(images: readonly ImageRow[], key: string): ImageRow[] {
    return images
      .flatMap(({ id }) => findImageById(this.deps.db, id) ?? [])
      .filter((image) => isFollowed(image) && readerOf(image) === key);
  }

  /** Waits for a place among the readings. The answer gives it back. */
  private async turn(): Promise<() => void> {
    if (this.reading < AT_ONCE) {
      this.reading += 1;
    } else {
      await new Promise<void>((resolve) => this.inLine.push(resolve));
    }
    return () => {
      const next = this.inLine.shift();
      if (next === undefined) {
        this.reading -= 1;
      } else {
        next();
      }
    };
  }
}

const watches = new WeakMap<AppDeps, RepositoryWatch>();

export function watchOf(deps: AppDeps): RepositoryWatch {
  const watch = watches.get(deps) ?? new RepositoryWatch(deps);
  watches.set(deps, watch);
  return watch;
}
