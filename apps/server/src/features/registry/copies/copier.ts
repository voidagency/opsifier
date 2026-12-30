import { setTimeout as sleep } from "node:timers/promises";
import {
  MAX_REGISTRY_ONLY_HERE,
  REGISTRY_COPY_KEPT_DAYS,
  type RegistryCopyProblem,
  type RegistryCopyProgress,
} from "@opsifier/contract";
import { runAs } from "../../../core/actions/source";
import type { AppDeps } from "../../../core/context";
import { SPACE_MARGIN_BYTES } from "../../backups/run";
import { readFolderDisk } from "../../server/disk";
import { qualifiedName } from "../../services/compile";
import { saveServiceSpec } from "../../services/repo";
import { applyRegistrySettings, sourceOf } from "../apply";
import { findLeftovers, isPast } from "../cleanup/leftovers";
import { dayOf, usualAtMost } from "../cleanup/settings";
import type { AskRegistry } from "../client";
import { findImages } from "../images-folder";
import { MANIFESTS, type Named } from "../manifests";
import { askingAs, findRegistry, keyOf, type RegistryRecord, targetOf } from "../record";
import { type FindFree, Removal } from "../removal";
import type { StoredCopyOf } from "../spec";
import { RegistryUnreachableError } from "../transport";
import {
  bytesOf,
  countOf,
  goneFor,
  type Held,
  heldIn,
  keyOfVersion,
  type Missing,
  missingFrom,
  NO_PAST,
  noted,
  onlyIn,
  ownIn,
  type Past,
  tagsByImage,
  type VersionName,
} from "./compare";
import { carriedOver, type Ledger, newLedger, readLedger, writeLedger } from "./ledger";
import { listingsOf } from "./listing";
import { lackedThere, trySource, type Way } from "./source";
import { isWhole, type Lacked, lackedBy } from "./whole";
import { type FollowRequest, type Listing, NOTHING_KNOWN } from "./wire";

const DAY_MS = 86_400_000;
/** How many versions are asked for at a time. */
const AT_ONCE = 3;
/** The longest one version may take: some are several gigabytes, and a line between two offices is slow. */
const SECONDS_FOR_ONE = 30 * 60;
/** After as many in a row that did not come, something is wrong with all of them. */
const MISSES_IN_A_ROW = 3;
/** A copy that is new gets this long to start before it is said not to answer. */
const STARTING_MS = 10 * 60_000;
/** How often the moment it was last up to date is saved. */
const NOTED_EVERY_MS = 60 * 60_000;
const DELETED_AT_ONCE = 50;
const SECONDS_FOR_THEM = 60;
/** The original is asked about each of them, one after the other. The rest waits for the next day. */
const LEFTOVERS_A_DAY = 500;
/** How many of the last days are looked back on to tell what is usual. */
const DAYS_KEPT = 14;
const WORTH_WAITING_MS = 1500;
/** Between two looks at a copy that is starting, and before one that brought nothing is asked again. */
const SETTLES_IN_STEPS = 5;
/** What its original lacks of a version as well may be sent there later. It is asked for again after as long. */
const LACKED_THERE_MS = 6 * 60 * 60_000;
/** How many versions are looked into at a time. */
const LOOKED_INTO_AT_ONCE = 200;

/** What a server knows of one copy it runs, for as long as the panel here runs. */
interface Following {
  /** What the original had when the panel last read it, and when that was. */
  original: Listing | null;
  toldAt: number;
  /** What the panel says is in the way of it. */
  problem: RegistryCopyProblem | null;
  /** The ways there are to its original, and those that let it in and brought nothing since a version came. */
  ways: readonly string[];
  vain: Set<string>;
  progress: RegistryCopyProgress;
  ledger: Ledger | null;
  /** What it knew of what it has before it copied this one. */
  past: Past;
  held: Held;
  /** By image, the digests it was found to have all of. What a digest names never changes. */
  whole: Map<string, Set<string>>;
  /** By image, those it has as much of as its original, which lacks a part as well, and when that was seen. */
  asThere: Map<string, Map<string, number>>;
  /** The versions it has only a part of. */
  partial: Set<string>;
  work: Promise<void> | null;
  /** It was told or asked something new while at work, which may have been past that by then. */
  isAskedAgain: boolean;
  /** How often each version did not come. Those go last, so that none keeps the others waiting. */
  misses: Map<string, number>;
  /** As many versions may leave at once, for somebody agreed to it. */
  agreed: number | null;
  /** When it last got a version, or when the panel here started. */
  movedAt: number;
  /** The mark of the last list it was compared with, and of the last it was found to have everything of. */
  compared: string | null;
  complete: string | null;
  /** The mark of the list somebody waits for it to have everything of, by nothing it knew before. */
  awaited: string | null;
  readonly over: AbortController;
}

/** `missed`: it did not come. `shut`: the copy does not go by its settings yet. */
type Outcome = "copied" | "missed" | "silent" | "shut";

type Copy = RegistryRecord & { id: string; copyOf: StoredCopyOf };

/** Whether another way to the original could change it. */
const isAboutTheWay = (problem: RegistryCopyProblem | null): boolean =>
  problem === "failed" || problem === "refused" || problem === "unreachable";

const wholeIn = ({ whole }: Following, image: string): Set<string> => {
  const known = whole.get(image) ?? new Set<string>();
  whole.set(image, known);
  return known;
};

/** Nothing it was found to have of an image is taken for granted any more, or of any. */
const lookAgainInto = ({ whole, asThere }: Following, image: string | null = null): void => {
  for (const known of [whole, asThere]) {
    if (image === null) {
      known.clear();
    } else {
      known.delete(image);
    }
  }
};

const say = (following: Following, change: Partial<RegistryCopyProgress>): void => {
  following.progress = { ...following.progress, ...change };
};

/**
 * Fills the copies of one server, and takes away in their turn what their originals no longer have. The panel
 * says what each original has; what is missing is asked of the copy itself, which then goes and gets it.
 */
export class Copier {
  private readonly followed = new Map<string, Following>();
  private isStopped = false;
  private readonly startedAt: number;

  constructor(private readonly deps: AppDeps) {
    this.startedAt = deps.now();
  }

  stop(): void {
    this.isStopped = true;
    for (const { over } of this.followed.values()) {
      over.abort();
    }
  }

  private of(id: string): Following {
    const known = this.followed.get(id);
    if (known !== undefined) {
      return known;
    }
    const currentAt = findRegistry(this.deps, id)?.spec.registry.copyOf?.currentAt ?? null;
    const fresh: Following = {
      original: null,
      toldAt: 0,
      problem: null,
      ways: [],
      vain: new Set(),
      progress: { ...NOTHING_KNOWN, currentAt },
      ledger: null,
      past: NO_PAST,
      held: new Map(),
      whole: new Map(),
      asThere: new Map(),
      partial: new Set(),
      work: null,
      isAskedAgain: false,
      misses: new Map(),
      agreed: null,
      movedAt: this.startedAt,
      compared: null,
      complete: null,
      awaited: null,
      over: new AbortController(),
    };
    this.followed.set(id, fresh);
    return fresh;
  }

  progressOf(id: string): RegistryCopyProgress {
    return this.of(id).progress;
  }

  /** Whether it was told of a list that it has yet to be compared with. */
  isBehind(id: string): boolean {
    const { original, compared } = this.of(id);
    return original !== null && original.mark !== compared;
  }

  /** When it last got a version. For one that got none since, when the panel here started. */
  movedAt(id: string): number {
    return this.of(id).movedAt;
  }

  /** Starts over with what is known of it, as when it is no longer a copy, or the copy of another. */
  forget(id: string): void {
    this.followed.get(id)?.over.abort();
    this.followed.delete(id);
    listingsOf(this.deps).forget(id);
  }

  /** Resolves once nothing is under way for it. */
  async settled(id: string): Promise<void> {
    for (let { work } = this.of(id); work !== null; { work } = this.of(id)) {
      await work;
    }
  }

  /**
   * Takes in what the panel says of its original, and gets on with it. False when it has to be told what that
   * one has: it goes by the last list it was given, and has none after the panel here started again.
   */
  follow(id: string, request: FollowRequest): boolean {
    const copy = this.copyNow(id);
    if (copy === null) {
      return true;
    }
    if (copy.copyOf.id !== request.original.id) {
      this.forget(id);
    }
    this.saveOriginal(id, request);
    const following = this.of(id);
    const { listing } = request;
    const told = (): string =>
      JSON.stringify([following.ways, following.problem, following.original?.mark ?? null]);
    const before = told();
    following.ways = request.original.ways;
    following.problem = request.problem ?? (listing === null ? "original-silent" : null);
    if (following.problem === null && listing !== null) {
      const { mark, images } = listing;
      const original = images !== null ? { mark, images } : following.original;
      if (original === null || original.mark !== mark) {
        return false;
      }
      following.original = original;
      following.toldAt = this.deps.now();
    }
    this.start(id, told() !== before);
    return true;
  }

  /** What a page can show at once is found out soon. The rest goes on for as long as it takes. */
  async soon(id: string): Promise<RegistryCopyProgress> {
    const { work } = this.of(id);
    if (work !== null) {
      await Promise.race([work, sleep(WORTH_WAITING_MS, undefined, { ref: false })]);
    }
    return this.progressOf(id);
  }

  /**
   * Waits a while for a copy to have everything of this very list of its original. What it has is read again
   * for it: a tag that went back and forth between two versions it has can be remembered wrong for an hour.
   * With `thorough`, nothing it was found to have all of is taken for granted either. What is under way ends
   * first, and can take longer than this waits: then neither has `begun`.
   */
  async settle(
    id: string,
    mark: string,
    ms: number,
    thorough = false,
  ): Promise<{ complete: boolean; begun: boolean }> {
    const following = this.of(id);
    const deadline = performance.now() + ms;
    const left = () => Math.max(0, deadline - performance.now());
    const orLater = (work: Promise<void>) => Promise.race([work, sleep(left(), undefined, { ref: false })]);
    if (following.awaited !== mark || thorough) {
      while (following.work !== null) {
        if (left() === 0) {
          return { complete: false, begun: false };
        }
        await orLater(following.work);
      }
      following.awaited = mark;
      following.complete = null;
      if (thorough) {
        lookAgainInto(following);
      }
      listingsOf(this.deps).forget(id);
      this.start(id);
    }
    // What it knows of the versions is only written down once its work is over.
    const isDone = () => following.complete === mark && following.work === null;
    while (!isDone() && left() > 0 && !following.over.signal.aborted) {
      if (following.work === null) {
        await sleep(Math.min(left(), this.deps.rollout.pollMs * SETTLES_IN_STEPS));
        this.start(id);
      }
      await orLater(following.work ?? Promise.resolve());
    }
    return { complete: isDone(), begun: true };
  }

  private start(id: string, isNew = true): void {
    const following = this.of(id);
    if (this.isStopped) {
      return;
    }
    if (following.work !== null) {
      following.isAskedAgain ||= isNew;
      return;
    }
    // The work is the panel's own, even when somebody's request is what sets it going.
    following.work = runAs({ origin: "system" }, () => this.work(id, following))
      .catch((error: unknown) => {
        if (!following.over.signal.aborted) {
          // Whatever it is, such as a file that can't be written: nobody may take it for up to date.
          say(following, { problem: "failed" });
          this.deps.logger.warn({ err: error, registry: id }, "Could not bring a copy up to date");
        }
      })
      .finally(() => {
        following.work = null;
      });
  }

  /** What is new while it is at work is gone into right after, and doesn't wait for the panel's next round. */
  private async work(id: string, following: Following): Promise<void> {
    do {
      following.isAskedAgain = false;
      await this.pass(id, following);
    } while (following.isAskedAgain && !following.over.signal.aborted);
  }

  /** Somebody agrees to as many versions leaving as they were shown. False when that is not how many there are. */
  agree(id: string, versions: number): boolean {
    const following = this.of(id);
    if (following.progress.stopped !== versions) {
      return false;
    }
    following.agreed = versions;
    say(following, { stopped: null });
    this.start(id);
    return true;
  }

  /** Somebody deleted a version here. What its original has under that tag takes its place. */
  lookAgain(id: string): void {
    const following = this.of(id);
    listingsOf(this.deps).forget(id);
    following.compared = null;
    if (following.original !== null) {
      this.start(id);
    }
  }

  /** Whether only the copy has this version. Null while there is no telling. */
  isOnlyHere(id: string, { image, tag }: VersionName): boolean | null {
    const own = this.of(id).ledger?.own ?? null;
    return own === null ? null : own.get(image)?.has(tag) === true;
  }

  private saveOriginal(id: string, { original, standby }: FollowRequest): void {
    this.changeCopyOf(id, (copyOf) => ({
      ...copyOf,
      // Whoever takes the place of an original lets in the same people, until something else is heard.
      ...(copyOf.id === original.id ? {} : { currentAt: null, isNew: true }),
      id: original.id,
      projectName: original.project,
      serviceName: original.service,
      // The one that worked stays. With no way now, so does the last there was: nothing is asked meanwhile.
      url: original.ways.some((way) => way === copyOf.url) ? copyOf.url : (original.ways[0] ?? copyOf.url),
      ...(standby === null ? {} : { standby }),
    }));
  }

  private changeCopyOf(id: string, change: (copyOf: StoredCopyOf) => StoredCopyOf): void {
    const { deps } = this;
    const copy = this.copyNow(id);
    if (copy === null) {
      return;
    }
    const { projectName, name, spec } = copy;
    const copyOf = change(copy.copyOf);
    if (JSON.stringify(copyOf) !== JSON.stringify(copy.copyOf)) {
      const registry = { ...spec.registry, copyOf };
      saveServiceSpec(deps.db, projectName, name, { ...spec, registry }, new Date(deps.now()));
    }
  }

  /** The copy as it is saved now. Null once it is none any more, or takes the place of its original. */
  private copyNow(id: string): Copy | null {
    const record = findRegistry(this.deps, id);
    const copyOf = record?.spec.registry.copyOf ?? null;
    return record === undefined || copyOf === null || copyOf.serving !== null
      ? null
      : { ...record, id, copyOf };
  }

  private async pass(id: string, following: Following): Promise<void> {
    const { deps } = this;
    const copy = this.copyNow(id);
    if (copy === null) {
      return;
    }
    while (!(await this.isReady(copy, following))) {
      if (deps.now() - copy.createdAt.getTime() >= STARTING_MS || this.copyNow(id) === null) {
        say(following, { problem: "silent" });
        return;
      }
      await this.aMoment(following);
    }
    if (following.problem !== null) {
      this.describe(following);
      say(following, { problem: following.problem });
      return;
    }
    let problem = await this.bringAll(copy, following);
    if (problem !== null && isAboutTheWay(problem)) {
      problem = await this.tryOtherWays(copy, following, problem);
    }
    if (problem === null) {
      await this.takeAway(copy, following);
    } else {
      say(following, { problem });
    }
  }

  private aMoment({ over }: Following): Promise<void> {
    return sleep(this.deps.rollout.pollMs * SETTLES_IN_STEPS, undefined, { signal: over.signal });
  }

  /** Has it get what it lacks on the way it takes now, or says why it doesn't come. */
  private async bringAll(copy: Copy, following: Following): Promise<RegistryCopyProblem | null> {
    const fill = async (): Promise<RegistryCopyProblem | null> => {
      try {
        return await this.fill(copy, following);
      } catch (error) {
        if (error instanceof RegistryUnreachableError) {
          return "silent";
        }
        throw error;
      }
    };
    const problem = await fill();
    if (problem !== "failed") {
      return problem;
    }
    // It takes in where its original is a moment after it takes in whom it lets in.
    await this.aMoment(following);
    return fill();
  }

  /**
   * When nothing comes on the way it takes, the other addresses of its original are tried one after the other.
   * The first that brings something is kept, until nothing comes on that one either.
   */
  private async tryOtherWays(
    copy: Copy,
    following: Following,
    problem: RegistryCopyProblem,
  ): Promise<RegistryCopyProblem | null> {
    let said = problem;
    for (const url of following.ways.filter((way) => way !== copy.copyOf.url)) {
      // A version that comes on none of them is no reason to go from one to the other for ever.
      if (problem === "failed" && following.vain.has(url)) {
        continue;
      }
      const way = this.wayOf(copy, url);
      const found = way === null ? "unreachable" : await trySource(this.deps, way, following.over.signal);
      if (found !== "open") {
        said = said === "unreachable" ? found : said;
        continue;
      }
      this.changeCopyOf(copy.id, (copyOf) => ({ ...copyOf, url }));
      const moved = this.copyNow(copy.id);
      if (moved === null || !(await this.isReady(moved, following))) {
        return said;
      }
      const next = await this.bringAll(moved, following);
      if (!isAboutTheWay(next)) {
        return next;
      }
      said = "failed";
    }
    return said;
  }

  private wayOf({ copyOf, ...copy }: Copy, url: string | null = copyOf.url): Way | null {
    const source = sourceOf(this.deps, copy);
    return source === null || url === null
      ? null
      : { ...source, url, inside: qualifiedName(copyOf.projectName, copyOf.serviceName) };
  }

  /** Whether it goes by its settings and says what it has. That is read here, and what it knew of its original. */
  private async isReady(copy: Copy, following: Following): Promise<boolean> {
    const { deps } = this;
    if ((await applyRegistrySettings(deps, targetOf(copy))) !== "applied") {
      return false;
    }
    try {
      const { signal } = following.over;
      following.held = heldIn(await listingsOf(deps).read(copy, { signal }));
      const { id, isNew, hadPlace } = copy.copyOf;
      if (following.ledger?.of !== id) {
        const kept = (await readLedger(deps, copy)) ?? newLedger(id);
        const isOfThisOne = kept.of === id && !isNew;
        following.past = { ...kept, hadPlace };
        following.ledger = isOfThisOne ? kept : hadPlace ? newLedger(id) : carriedOver(kept, id);
      }
      following.partial.clear();
      await this.lookInto(copy, following);
      return true;
    } catch (error) {
      if (error instanceof RegistryUnreachableError) {
        return false;
      }
      throw error;
    }
  }

  /** Whether a version is known to be here with all that it names, or with all of that its original has. */
  private hasAllThereIs(following: Following, image: string, digest: string): boolean {
    const seenAt = following.asThere.get(image)?.get(digest);
    return (
      wholeIn(following, image).has(digest) ||
      (seenAt !== undefined && this.deps.now() - seenAt < LACKED_THERE_MS)
    );
  }

  /**
   * Looks into the versions it has of what its original has, which their list doesn't tell: one can be there
   * without all that it names. Each is looked into once, and what lacks something is to be copied again. So
   * is, a few times a day, what its original lacked a part of as well: it can have got that since.
   */
  private async lookInto(copy: Copy, following: Following): Promise<void> {
    const { ledger, held, partial, over } = following;
    const unseen = [...held].flatMap(([image, tags]) =>
      [...tags.values()].flatMap(({ tag, digest }) => {
        const known = ledger?.notes.get(image)?.get(tag);
        const isWanted = known?.goneSince === null && known.digest === digest;
        const isSeen =
          this.hasAllThereIs(following, image, digest) || partial.has(keyOfVersion({ image, tag }));
        return isWanted && !isSeen ? [{ image, tag, digest }] : [];
      }),
    );
    const ask = askingAs(this.deps, copy);
    for (let at = 0; at < unseen.length; at += LOOKED_INTO_AT_ONCE) {
      const some = unseen.slice(at, at + LOOKED_INTO_AT_ONCE);
      const lacked = await lackedBy(ask, some, { signal: over.signal });
      for (const [index, version] of some.entries()) {
        const found = lacked[index];
        if (found !== undefined && isWhole(found)) {
          wholeIn(following, version.image).add(version.digest);
        } else {
          partial.add(keyOfVersion(version));
        }
      }
    }
  }

  /** Has the copy get what it lacks. Answers with what is in the way, if anything is. */
  private async fill(copy: Copy, following: Following): Promise<RegistryCopyProblem | null> {
    const { deps } = this;
    const { held, misses, partial, over } = following;
    const run = {
      from: null as Listing | null,
      mark: null as string | null,
      toldAt: 0,
      missing: [] as Missing[],
      underWay: new Set<Missing>(),
      copied: 0,
      missedInARow: 0,
      stop: null as RegistryCopyProblem | "shut" | null,
    };
    const tell = (): void => {
      const left = [...run.missing, ...run.underWay];
      say(following, {
        missing: { versions: left.length, bytes: bytesOf(left, held) },
        versions: countOf(held) - partial.size,
      });
    };

    /** What there is to do, by the latest list there is: another may have come while versions were copied. */
    const compare = async (): Promise<"compared" | "empty"> => {
      const { original, ledger, toldAt } = following;
      if (original === null || ledger === null || original === run.from) {
        return "compared";
      }
      if (original.images.length === 0 && held.size > 0) {
        return "empty";
      }
      run.from = original;
      run.mark = original.mark;
      run.toldAt = toldAt;
      ledger.own = ownIn(held, original, ledger, following.past);
      ledger.notes = noted(ledger.notes, original, held, toldAt, ledger.own);
      await this.lookInto(copy, following);
      const busy = new Set([...run.underWay].map(keyOfVersion));
      const missesOf = (one: Missing): number => misses.get(keyOfVersion(one)) ?? 0;
      run.missing = missingFrom(held, ledger.notes, partial)
        .filter((one) => !busy.has(keyOfVersion(one)))
        .sort((one, other) => missesOf(one) - missesOf(other));
      this.describe(following);
      tell();
      await writeLedger(deps, copy, ledger);
      say(following, { comparedAt: new Date(toldAt).toISOString(), problem: null });
      following.compared = original.mark;
      this.changeCopyOf(copy.id, (copyOf) => ({ ...copyOf, isNew: false, hadPlace: false }));
      return "compared";
    };

    if ((await compare()) === "empty") {
      return "original-empty";
    }
    const room = await this.roomFor(copy);
    const work = async (): Promise<void> => {
      while (run.stop === null && run.missedInARow < MISSES_IN_A_ROW && !over.signal.aborted) {
        if ((await compare()) === "empty") {
          run.stop = "original-empty";
          return;
        }
        const next = run.missing.shift();
        if (next === undefined) {
          return;
        }
        run.underWay.add(next);
        const key = keyOfVersion(next);
        const outcome = (await room.holds(next.bytes)) ? await this.fetch(copy, following, next) : "full";
        run.underWay.delete(next);
        if (outcome === "copied") {
          run.copied += 1;
          following.movedAt = deps.now();
          run.missedInARow = 0;
          misses.delete(key);
          following.vain.clear();
          partial.delete(key);
          const { image, ...version } = next;
          held.set(image, (held.get(image) ?? new Map()).set(next.tag, { ...version, downloadedAt: null }));
        } else if (outcome === "missed") {
          run.missedInARow += 1;
          misses.set(key, (misses.get(key) ?? 0) + 1);
        } else {
          run.stop ??= outcome;
        }
        if (outcome === "copied") {
          tell();
        }
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, work));
    over.signal.throwIfAborted();
    if (run.stop === "original-empty") {
      return run.stop;
    }
    // Looked at again as a whole: what did not come may have left the original meanwhile.
    run.from = null;
    await compare();
    if (run.missing.length === 0) {
      following.complete = run.mark;
      this.noteCurrent(copy.id, following, new Date(run.toldAt).toISOString());
      return null;
    }
    if (run.stop !== null || run.copied > 0) {
      return run.stop === "shut" ? null : run.stop;
    }
    const way = this.wayOf(copy);
    const found = way === null ? "open" : await trySource(deps, way, over.signal);
    if (found !== "open") {
      return found;
    }
    if (way !== null) {
      following.vain.add(way.url);
    }
    return "failed";
  }

  /**
   * Has the copy ask its original for one version, with all that it names. It answers a request once it has
   * what it was asked for. Of a list of images that is the list and nothing more, whichever way it is asked
   * for: each image in it is asked for by its own digest, and so is a list in a list.
   */
  private async fetch(copy: Copy, following: Following, { image, tag, digest }: Missing): Promise<Outcome> {
    const { signal } = following.over;
    const ask = askingAs(this.deps, copy);
    const get = async (reference: string) => {
      const path = `/v2/${image}/manifests/${reference}`;
      const [answer] = await ask([{ method: "HEAD", path, accept: MANIFESTS }], {
        seconds: SECONDS_FOR_ONE,
        signal,
      });
      return answer;
    };
    try {
      const answer = await get(tag);
      if (answer?.status === 401 || answer?.status === 403) {
        return "shut";
      }
      if (answer?.status !== 200 || answer.headers.get("docker-content-digest") !== digest) {
        return "missed";
      }
      if (this.hasAllThereIs(following, image, digest)) {
        return "copied";
      }
      const lacked = await this.complete(ask, { image, digest }, get, signal);
      if (isWhole(lacked)) {
        wholeIn(following, image).add(digest);
        return "copied";
      }
      if (!(await this.isAsItIsThere(copy, { image, tag }, lacked, signal))) {
        return "missed";
      }
      const asThere = following.asThere.get(image) ?? new Map<string, number>();
      following.asThere.set(image, asThere.set(digest, this.deps.now()));
      return "copied";
    } catch (error) {
      if (!(error instanceof RegistryUnreachableError)) {
        throw error;
      }
      // One that takes longer than it may goes on by itself. A copy that says nothing at all is silent.
      const isThere = await ask([{ method: "GET", path: "/v2/" }], { signal }).then(
        () => true,
        () => false,
      );
      return isThere ? "missed" : "silent";
    }
  }

  /** Has it get what a version names and is not there. Answers with what still isn't after that. */
  private async complete(
    ask: AskRegistry,
    version: Named,
    get: (reference: string) => Promise<unknown>,
    signal: AbortSignal,
  ): Promise<Lacked> {
    const asked = new Set<string>();
    for (;;) {
      const [lacked = { manifests: [version.digest], files: [] }] = await lackedBy(ask, [version], {
        signal,
      });
      const next = lacked.manifests.filter((digest) => !asked.has(digest));
      if (next.length === 0) {
        return lacked;
      }
      for (const digest of next) {
        asked.add(digest);
        await get(digest);
      }
    }
  }

  /** A list can name an image that nobody ever sent. Then a copy without it has all that its original has. */
  private async isAsItIsThere(
    copy: Copy,
    { image, tag }: VersionName,
    { manifests, files }: Lacked,
    signal: AbortSignal,
  ): Promise<boolean> {
    const way = this.wayOf(copy);
    const lacked = [...manifests, ...files];
    const theirs = way === null ? null : await lackedThere(this.deps, way, image, lacked, signal);
    if (theirs === null || !lacked.every((digest) => theirs.has(digest))) {
      return false;
    }
    this.deps.logger.info(
      { registry: copy.id, version: keyOfVersion({ image, tag }), lacked },
      "The original of a copy lacks a part of a version itself",
    );
    return true;
  }

  /** What is left on the disk of its images. It is read again before it is said that there is none. */
  private async roomFor(copy: Copy): Promise<{ holds(bytes: number): Promise<boolean> }> {
    const read = async (): Promise<number> => {
      const images = await findImages(this.deps, copy);
      const disk = images === null ? null : await readFolderDisk(this.deps, images.path);
      // A disk that can't be read stands in nobody's way.
      return disk === null ? Number.POSITIVE_INFINITY : disk.freeBytes - SPACE_MARGIN_BYTES;
    };
    let left = await read();
    return {
      holds: async (bytes) => {
        if (left < bytes) {
          left = await read();
        }
        if (left < bytes) {
          return false;
        }
        left -= bytes;
        return true;
      },
    };
  }

  private noteCurrent(id: string, following: Following, at: string): void {
    say(following, { currentAt: at, problem: null });
    this.changeCopyOf(id, (copyOf) =>
      copyOf.currentAt !== null && Date.parse(at) - Date.parse(copyOf.currentAt) < NOTED_EVERY_MS
        ? copyOf
        : { ...copyOf, currentAt: at },
    );
  }

  /** What it has and what it lacks, going by what it last knew of its original. */
  private describe(following: Following): void {
    const { ledger, held, partial, original } = following;
    if (ledger === null) {
      return;
    }
    const { notes } = ledger;
    const isUnknown = original === null && (notes.size === 0 || ledger.own === null);
    const missing = missingFrom(held, notes, partial);
    const only = onlyIn(held, ledger.own ?? new Map());
    const isWaiting = ledger.stopped !== null && following.agreed === null;
    say(following, {
      missing: isUnknown ? null : { versions: missing.length, bytes: bytesOf(missing, held) },
      versions: countOf(held) - partial.size,
      leaving: goneFor(notes, held, 0, Number.POSITIVE_INFINITY).length,
      stopped: isWaiting ? this.dueNow(ledger, held).length : null,
      onlyHere: only
        .slice(0, MAX_REGISTRY_ONLY_HERE)
        .map(({ image, tag, bytes, sentAt, differs }) => ({ image, tag, bytes, pushedAt: sentAt, differs })),
      onlyHereDiffering: only.filter(({ differs }) => differs).length,
      onlyHereTotal: only.length,
    });
  }

  private dueNow({ notes }: Ledger, held: Held): VersionName[] {
    return goneFor(notes, held, REGISTRY_COPY_KEPT_DAYS * DAY_MS, this.deps.now());
  }

  /**
   * Once a day, what left the original long enough ago leaves the copy. Far more at once than what is usual
   * waits for somebody, as with the clean-up of a registry. The days it waits make it no more usual: it goes
   * by the day it stopped until somebody agrees, or until there is no more than that to leave.
   */
  private async takeAway(copy: Copy, following: Following): Promise<void> {
    const { deps } = this;
    const { ledger, held, original } = following;
    const agreed = following.agreed ?? 0;
    following.agreed = null;
    const now = deps.now();
    const today = dayOf(now);
    if (ledger === null || original === null || (ledger.day === today && agreed === 0)) {
      return;
    }
    const due = this.dueNow(ledger, held);
    const sent = original.images.map(({ versions }) => ({
      versions: versions.map(({ sentAt }) => ({ pushedAt: sentAt })),
    }));
    const past = { day: ledger.day, nights: ledger.days, skippedDays: 0 };
    const atMost = ledger.stopped ?? usualAtMost(sent, past, now);
    if (due.length > Math.max(agreed, atMost)) {
      if (ledger.stopped === null) {
        ledger.stopped = atMost;
        await writeLedger(deps, copy, ledger);
      }
      this.describe(following);
      return;
    }
    const target = targetOf(copy);
    const ask = askingAs(deps, copy);
    const options = { seconds: SECONDS_FOR_THEM, signal: following.over.signal };
    const way = this.wayOf(copy);
    // What its original still has it keeps as well, with a tag or without.
    const findFree: FindFree = async (image, digests) =>
      way === null ? new Set() : lackedThere(deps, way, image, digests, following.over.signal);
    let gone = 0;
    try {
      for (const [image, tags] of tagsByImage(due)) {
        const removal = new Removal(deps, { ask, image, options, findFree });
        for (let at = 0; at < tags.length; at += DELETED_AT_ONCE) {
          const chosen = tags.slice(at, at + DELETED_AT_ONCE).flatMap((tag) => {
            const digest = held.get(image)?.get(tag)?.digest;
            return digest === undefined ? [] : [{ tag, digest }];
          });
          await removal.tags(chosen, ({ tag }, outcome) => {
            // One that names something else by now is compared with the original again first.
            if (outcome !== "moved") {
              ledger.notes.get(image)?.delete(tag);
              held.get(image)?.delete(tag);
              gone += 1;
              // Another version may name what goes along with this one.
              lookAgainInto(following, image);
            }
          });
        }
      }
      await this.takeLeftovers(copy, following, findFree);
    } finally {
      ledger.day = today;
      ledger.stopped = null;
      if (due.length <= atMost) {
        // What somebody agreed to says nothing of what a day usually takes away.
        ledger.days = [gone, ...ledger.days].slice(0, DAYS_KEPT);
      }
      await writeLedger(deps, copy, ledger);
      if (gone > 0) {
        listingsOf(deps).forget(copy.id);
        const count = `${gone} ${gone === 1 ? "version" : "versions"}`;
        deps.actions.record({
          type: "registry.copy-removal",
          title: `Take ${count} away from ${keyOf(target)}, gone from its original for ${REGISTRY_COPY_KEPT_DAYS} days`,
          ...target,
        });
      }
      this.describe(following);
    }
  }

  /** What has had no tag here for as long goes too, unless its original still has it. */
  private async takeLeftovers(copy: Copy, following: Following, findFree: FindFree): Promise<void> {
    const { deps } = this;
    const { signal } = following.over;
    const past = (await findLeftovers(deps, copy))
      .filter((one) => isPast(one, REGISTRY_COPY_KEPT_DAYS, deps.now()))
      .slice(0, LEFTOVERS_A_DAY);
    const ask = askingAs(deps, copy);
    const options = { seconds: SECONDS_FOR_THEM, signal };
    for (const image of new Set(past.map((one) => one.image))) {
      const some = past.filter((one) => one.image === image);
      let gone = 0;
      try {
        await new Removal(deps, { ask, image, options, findFree }).untagged(some, () => {
          gone += 1;
          lookAgainInto(following, image);
        });
      } finally {
        if (gone > 0) {
          deps.logger.info({ registry: copy.id, image, gone }, "A copy let go of what had no tag");
        }
      }
    }
  }
}

const copiers = new WeakMap<AppDeps, Copier>();

export function copierOf(deps: AppDeps): Copier {
  const known = copiers.get(deps) ?? new Copier(deps);
  copiers.set(deps, known);
  return known;
}

export function stopCopying(deps: AppDeps): void {
  copiers.get(deps)?.stop();
  copiers.delete(deps);
}
