import { isRegistryImageName, registryTagName } from "@opsifier/contract";
import { z } from "zod";
import type { AppDeps } from "../../core/context";
import { type AskRegistry, DIGEST, readAs, search, tagNames } from "./client";
import { askInTurn, MANIFESTS, readCited } from "./manifests";
import { type AskOptions, RegistryUnreachableError } from "./transport";

/**
 * A registry that is asked to delete a tag takes the name away and keeps what it named, which it never goes
 * through again: nothing of it leaves the disk before that is deleted by its digest as well. A deletion by
 * digest takes along every tag that names it by then, whoever sent it, and none that names something else.
 *
 * So what somebody chose goes by its digest wherever it can, a few at a time. What the tags name and what is
 * needed is looked at again before the next ones, once that is about a second old. A name that is given within
 * that second goes all the same. Nobody is kept from pushing for it: a build that is refused in the middle of
 * the night would be worse.
 */

/** Says which of these manifests of an image nobody needs any more. In doubt it leaves one out. */
export type FindFree = (image: string, digests: readonly string[]) => Promise<ReadonlySet<string>>;

/** A tag, and what it named when it was chosen. */
export interface Tagged {
  tag: string;
  digest: string;
}

/** An image or a list of them without a tag, and all that it holds, each after what holds it. */
export interface Untagged {
  digest: string;
  held: readonly string[];
}

/**
 * What came of a tag that was to go. One that `moved` was sent again, and names what nobody chose. One that is
 * `needed` was put to use since it was chosen. Both stay.
 */
export type TagOutcome = "deleted" | "missing" | "moved" | "needed";

/** What is needed of an image at one moment. */
export interface Needs<T extends Tagged> {
  /** Whether something asks for a version, by its tag or otherwise. */
  version(version: T): boolean;
  /** Whether something asks for a manifest by its digest. */
  manifest(digest: string): boolean;
}

/** One image to take something away from. */
export interface RemovalFrom<T extends Tagged> {
  ask: AskRegistry;
  image: string;
  options?: AskOptions;
  /** Asked once, before anything goes. */
  findFree?: FindFree;
  /** Read again with every look at the tags. What it throws ends the removal. */
  readNeeds?: () => Promise<Needs<T>>;
}

interface Look<T extends Tagged> {
  /** What each tag names. */
  names: ReadonlyMap<string, string>;
  needs: Needs<T> | null;
  endedAt: number;
}

/** What each manifest holds when it is a list, as far as is known. Each comes after what holds it. */
type Holding = ReadonlyMap<string, readonly string[]>;

/** Few enough to be gone within a moment of the look before them. */
const DELETED_IN_A_ROW = 20;

const foundTags = z.object({
  data: z.object({
    ImageList: z.object({ Results: z.array(z.object({ Tag: z.string(), Digest: z.string() })) }),
  }),
});

/** What each tag of an image names at this moment. None for an image that is not there. */
export async function namesIn(
  ask: AskRegistry,
  image: string,
  options?: AskOptions,
): Promise<Map<string, string>> {
  if (!isRegistryImageName(image)) {
    return new Map();
  }
  const [found, listed] = await ask(
    [
      search(`{ImageList(repo:"${image}"){Results{Tag Digest}}}`),
      { method: "GET", path: `/v2/${image}/tags/list` },
    ],
    options,
  );
  if (found === undefined || listed === undefined) {
    throw new RegistryUnreachableError("The registry did not answer.");
  }
  const { Results } = readAs(foundTags, found).data.ImageList;
  const names = new Map(Results.map(({ Tag, Digest }) => [Tag, Digest]));
  // Its search says nothing of a tag that came a moment ago, nor of a list that has none of its images.
  const unsaid = (listed.status === 404 ? [] : (readAs(tagNames, listed).tags ?? [])).filter(
    (tag) => !names.has(tag) && registryTagName.safeParse(tag).success,
  );
  const answers = await askInTurn(
    ask,
    unsaid.map((tag) => ({ method: "HEAD", path: `/v2/${image}/manifests/${tag}`, accept: MANIFESTS })),
    options,
  );
  for (const [index, tag] of unsaid.entries()) {
    const answer = answers[index];
    const digest = answer?.headers.get("docker-content-digest");
    if (digest !== undefined && DIGEST.test(digest)) {
      names.set(tag, digest);
    } else if (answer?.status !== 404) {
      throw new RegistryUnreachableError("The registry did not say what a tag names.");
    }
  }
  return names;
}

/** These with all that they hold. */
function withHeld(holding: Holding, digests: Iterable<string>): ReadonlySet<string> {
  const found = new Set(digests);
  // What is added on the way is gone through as well.
  for (const digest of found) {
    for (const held of holding.get(digest) ?? []) {
      found.add(held);
    }
  }
  return found;
}

function throwRefused([status]: readonly number[]): void {
  if (status !== undefined) {
    throw new RegistryUnreachableError(`The registry answered ${status} to a deletion.`);
  }
}

/**
 * Takes away what was chosen of one image. What came of each is said as soon as it is known: what has gone
 * by the time the rest fails has gone.
 */
export class Removal<T extends Tagged = Tagged> {
  private last: Look<T> | null = null;
  /** What was deleted, by digest or by tag. */
  private readonly gone = new Set<string>();

  constructor(
    private readonly deps: Pick<AppDeps, "logger" | "rollout">,
    private readonly from: RemovalFrom<T>,
  ) {}

  /** What was last seen, as long as that is no older than the panel lets it be anywhere, or what there is now. */
  private async look(again = false): Promise<Look<T>> {
    const { last, deps } = this;
    if (last !== null && !again && performance.now() - last.endedAt < deps.rollout.pollMs) {
      return last;
    }
    const { ask, image, options, readNeeds } = this.from;
    options?.signal?.throwIfAborted();
    const needs = (await readNeeds?.()) ?? null;
    const names = await namesIn(ask, image, options);
    // A tag of what was deleted was sent again since, or the search is late to tell. The registry itself knows.
    const doubtful = [...names].flatMap(([tag, digest]) =>
      this.gone.has(tag) || this.gone.has(digest) ? [tag] : [],
    );
    const answers = await askInTurn(
      ask,
      doubtful.map((tag) => ({ method: "HEAD", path: `/v2/${image}/manifests/${tag}`, accept: MANIFESTS })),
      options,
    );
    for (const [index, tag] of doubtful.entries()) {
      if (answers[index]?.status === 404) {
        names.delete(tag);
      }
    }
    this.last = { needs, names, endedAt: performance.now() };
    return this.last;
  }

  /** Has a few deleted, and says of each what was answered before the next one is. */
  private async delete(
    references: readonly string[],
    heard: (reference: string, status: number) => void,
  ): Promise<void> {
    const { ask, image, options } = this.from;
    await ask(
      references.map((reference) => ({ method: "DELETE", path: `/v2/${image}/manifests/${reference}` })),
      { ...options, onAnswer: ({ status }, index) => heard(references[index] ?? "", status) },
    );
  }

  /**
   * Deletes those of these manifests that can go. `choose` says by each look which tags leave, so that what
   * they name can go, and what leaves with all that it holds. What is refused is asked again for as long as
   * others go: the list that named it may have been one of them. Answers with those that stayed for a reason
   * nobody knows, and what the registry said of them.
   */
  private async takeManifests(
    holding: Holding,
    choose: (look: Look<T>) => { tags: Pick<ReadonlySet<string>, "has">; digests: Iterable<string> },
    note?: (digest: string) => void,
  ): Promise<ReadonlyMap<string, number>> {
    const { image, findFree } = this.from;
    const all = [...holding.keys()];
    const free = findFree === undefined || all.length === 0 ? null : await findFree(image, all);
    const failed = new Map<string, number>();
    let left = all;
    for (let before = Number.POSITIVE_INFINITY; left.length > 0 && left.length < before; ) {
      before = left.length;
      const refused: string[] = [];
      for (let at = 0; at < left.length; at += DELETED_IN_A_ROW) {
        const look = await this.look();
        const { tags, digests } = choose(look);
        const leaving = withHeld(holding, digests);
        const staying = withHeld(holding, [
          ...[...look.names].flatMap(([tag, digest]) => (tags.has(tag) ? [] : [digest])),
          ...all.filter((digest) => free?.has(digest) === false || look.needs?.manifest(digest) === true),
        ]);
        const due = left
          .slice(at, at + DELETED_IN_A_ROW)
          .filter((digest) => leaving.has(digest) && !staying.has(digest));
        await this.delete(due, (digest, status) => {
          failed.delete(digest);
          if ([200, 202, 404].includes(status)) {
            this.gone.add(digest);
            note?.(digest);
            return;
          }
          refused.push(digest);
          if (status !== 405 && status !== 409) {
            failed.set(digest, status);
          }
        });
      }
      left = refused;
    }
    return failed;
  }

  /**
   * Takes tags away with what they were seen to name, and all that only they named. The other tags lose
   * nothing, and one of these that names something else by now stays with that.
   */
  async tags(chosen: readonly T[], note: (version: T, outcome: TagOutcome) => void): Promise<void> {
    const { ask, image, options } = this.from;
    const { logger } = this.deps;
    /** Those there is nothing to say of yet. */
    const left = new Map(chosen.map((version) => [version.tag, version]));
    /** Those whose manifests go, or began to. */
    const leaving = new Map(left);
    const hasGone = ({ tag, digest }: T): boolean => this.gone.has(digest) || this.gone.has(tag);
    const settle = (version: T, outcome: TagOutcome): void => {
      left.delete(version.tag);
      if (!hasGone(version)) {
        leaving.delete(version.tag);
      }
      note(version, outcome);
    };
    let seen: Look<T> | null = null;
    const goBy = (look: Look<T>): void => {
      // What has gone since it was taken still shows in one that was seen before.
      for (const version of look === seen ? [] : [...left.values()]) {
        const named = look.names.get(version.tag);
        if (named === undefined) {
          settle(version, hasGone(version) ? "deleted" : "missing");
        } else if (named !== version.digest || hasGone(version)) {
          settle(version, "moved");
        } else if (look.needs?.version(version) === true) {
          settle(version, "needed");
        }
      }
      seen = look;
    };

    try {
      const named = chosen.map(({ digest }) => ({ image, digest }));
      // Read before anything goes: what a list held can't be told once it is gone.
      const parts = [...(await readCited(ask, named, options)).values()];
      const failed = await this.takeManifests(
        new Map(parts.map(({ digest, cited }) => [digest, cited?.manifests ?? []])),
        (look) => {
          goBy(look);
          return { tags: left, digests: [...leaving.values()].map(({ digest }) => digest) };
        },
      );
      if (failed.size > 0) {
        // The tags can go without. What they named has no name then, and the clean-up can find it.
        logger.info(
          { image, failed: Object.fromEntries(failed) },
          "Not all that a tag names could be deleted",
        );
      }
      // What is still there was sent again, or something else needs what it names. Then only the name goes, with
      // whatever it names by then: so that is looked at right before.
      while (left.size > 0) {
        goBy(await this.look(true));
        const refused: number[] = [];
        await this.delete([...left.keys()].slice(0, DELETED_IN_A_ROW), (tag, status) => {
          const version = left.get(tag);
          if (status === 200 || status === 202) {
            this.gone.add(tag);
          } else if (status === 404 && version !== undefined) {
            settle(version, "missing");
          } else {
            refused.push(status);
          }
        });
        throwRefused(refused);
      }
    } finally {
      for (const version of [...left.values()].filter(hasGone)) {
        settle(version, "deleted");
      }
    }
  }

  /** Takes away those of these that no tag names and nobody needs, with what they hold. */
  async untagged(several: readonly Untagged[], note: (digest: string) => void): Promise<void> {
    const holding = new Map<string, readonly string[]>();
    for (const { digest, held } of several) {
      holding.set(digest, held);
      for (const one of held.filter((other) => !holding.has(other))) {
        holding.set(one, []);
      }
    }
    const chosen = { tags: new Set<string>(), digests: several.map(({ digest }) => digest) };
    const failed = await this.takeManifests(holding, () => chosen, note);
    throwRefused([...failed.values()]);
  }
}
