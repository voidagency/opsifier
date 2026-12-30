import type { RegistryCleanupRule } from "@opsifier/contract";
import type { ActionContext } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { conflict } from "../../../core/errors";
import type { ServiceTarget } from "../../services/service";
import { datesIn } from "../copies/inherited";
import { keyOfNamed } from "../manifests";
import { answered, askingAs, requireRegistry } from "../record";
import { type FindFree, Removal } from "../removal";
import type { StoredCleanup } from "../spec";
import { findLeftovers } from "./leftovers";
import { type Others, othersNow, readOthers } from "./others";
import { nameOf, namesOn, type Plan, planOf } from "./plan";
import type { Decision } from "./rules";
import { stateOf } from "./settings";
import { Uses, usesHere } from "./uses";
import { listVersions, type Version } from "./versions";

/** What these hold is read together, and goes before any other version does. */
const DELETED_TOGETHER = 50;
const SECONDS_FOR_THEM = 60;

const wordsFor = ({ tags, keep }: RegistryCleanupRule): string => {
  switch (keep.type) {
    case "always":
      return `${tags} always stays`;
    case "days":
      return `${tags} stays ${keep.days} days`;
    case "latest":
      return `the last ${keep.count} of ${tags} stay`;
  }
};

/** What the services of every server need: those of this one as they are now, and the others as they said. */
export const everyUse = async (
  deps: Pick<AppDeps, "config" | "db" | "docker" | "secrets">,
  others: Pick<Others, "uses">,
): Promise<Uses> => new Uses([...(await usesHere(deps)), ...others.uses]);

const isNeeded = (uses: Uses, image: string, digest: string): boolean =>
  uses.has(image, { tag: digest, digest, manifests: [] });

/** What no service asks for by its digest. Nothing passes for that while a server can't say what it uses. */
export const unusedIn =
  (deps: AppDeps): FindFree =>
  async (image, digests) => {
    try {
      const others = await readOthers(deps);
      if (others.silent.count === 0) {
        const uses = await everyUse(deps, others);
        return new Set(digests.filter((digest) => !isNeeded(uses, image, digest)));
      }
    } catch (error) {
      deps.logger.warn({ err: error, image }, "Could not tell which images this server uses");
    }
    return new Set();
  };

/** What is on a plan, by image and named as it was looked at. */
export function byImage({ leaving, untagged }: Pick<Plan, "leaving" | "untagged">): Map<string, Set<string>> {
  const images = new Set([...leaving, ...untagged].map(({ image }) => image));
  const isIn = (image: string) => (one: { image: string }) => one.image === image;
  return new Map(
    [...images].map((image) => [
      image,
      namesOn({ leaving: leaving.filter(isIn(image)), untagged: untagged.filter(isIn(image)) }),
    ]),
  );
}

/** What has left so far, by name. */
export interface Gone {
  versions: Set<string>;
  untagged: Set<string>;
}

/** Enough of a digest to tell it from the others. */
const shortened = (digest: string): string => digest.slice(0, "sha256:".length + 12);

/** The rules in force, for as long as somebody agrees to what they take away. */
function rulesInForce(deps: AppDeps, target: ServiceTarget): StoredCleanup {
  const { cleanup } = requireRegistry(deps, target).spec.registry;
  if (stateOf(cleanup) !== "on") {
    throw conflict(
      "registry_cleanup_stopped",
      "Its rules were changed or stopped meanwhile. The rest stays.",
    );
  }
  return cleanup;
}

/**
 * Deletes what was planned, one image after the other, and notes in `gone` what has gone as it goes. Each
 * image is looked at again first, and what its tags name and the services need all along: what is sent again
 * or used again stays, as does the rest once the rules are changed or stopped, and nothing is deleted that
 * nobody saw coming.
 */
export async function deletePlanned(
  deps: AppDeps,
  { log, signal }: Pick<ActionContext, "log" | "signal">,
  target: ServiceTarget,
  planned: ReadonlyMap<string, ReadonlySet<string>>,
  gone: Gone,
): Promise<void> {
  const record = requireRegistry(deps, target);
  const ask = askingAs(deps, record);
  const dates = await datesIn(deps, record);
  const options = { seconds: SECONDS_FOR_THEM, signal };
  const usesNow = async (): Promise<Uses> => everyUse(deps, await othersNow(deps, signal));
  let left = 0;
  for (const [image, names] of planned) {
    signal.throwIfAborted();
    const cleanup = rulesInForce(deps, target);
    const found = await answered(deps, target, () => listVersions(ask, image, { signal }));
    const versions = found.map((version) => dates.ofVersion(image, version));
    const leftovers = await findLeftovers(deps, record, { image });
    const stock = { images: [{ name: image, versions }], leftovers };
    const { leaving, untagged } = planOf(stock, cleanup, await usesNow(), deps.now());
    const due = leaving.filter((decision) => names.has(nameOf(decision)));
    const past = untagged.filter((leftover) => names.has(keyOfNamed(leftover)));
    left += names.size - due.length - past.length;
    const removal = new Removal<Version & { decision: Decision }>(deps, {
      ask,
      image,
      options,
      readNeeds: async () => {
        rulesInForce(deps, target);
        const uses = await usesNow();
        return {
          version: (version) => uses.has(image, version),
          manifest: (digest) => isNeeded(uses, image, digest),
        };
      },
    });
    for (let at = 0; at < due.length; at += DELETED_TOGETHER) {
      const some = due.slice(at, at + DELETED_TOGETHER);
      const chosen = some.map((decision) => ({ ...decision.version, decision }));
      await answered(deps, target, () =>
        removal.tags(chosen, ({ tag, pushedAt, decision }, outcome) => {
          if (outcome !== "deleted") {
            left += 1;
            return;
          }
          gone.versions.add(nameOf(decision));
          const { rule } = decision;
          const sent = pushedAt?.slice(0, 10) ?? "an unknown day";
          const why = cleanup.rules[rule];
          log(
            `Deleted ${image}:${tag}, sent on ${sent}${why === undefined ? "" : ` (rule ${rule + 1}: ${wordsFor(why)})`}`,
          );
        }),
      );
    }
    for (let at = 0; at < past.length; at += DELETED_TOGETHER) {
      const some = new Map(past.slice(at, at + DELETED_TOGETHER).map((one) => [one.digest, one]));
      await answered(deps, target, () =>
        removal.untagged([...some.values()], (digest) => {
          const leftover = some.get(digest);
          if (leftover !== undefined) {
            some.delete(digest);
            gone.untagged.add(keyOfNamed(leftover));
            log(`Deleted ${image}@${shortened(digest)}, without a tag since ${leftover.since.slice(0, 10)}`);
          }
        }),
      );
      left += some.size;
    }
  }
  if (left > 0) {
    log(`${left} more were to go, and are left as they are: something changed since they were looked at.`);
  }
}
