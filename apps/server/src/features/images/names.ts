import type { ImageBuildName, ImageNameOutcome } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import type { AppError } from "../../core/errors";
import { Lane } from "../../core/lane";
import { registryProblem, sessionOf } from "./destinations";
import { type Manifest, RegistryError, type RegistrySession } from "./oci/client";
import type { Target } from "./plan";
import { failure } from "./problems";
import { type BuildRow, findTag, saveTag } from "./repo";

/**
 * Giving an image its names, in every registry it was sent to. The panel does it and not the server that
 * built the image: it alone knows what each name led to, and which build came last.
 */

/** A repository an image is in, and the account that writes there. */
export interface Place {
  key: string;
  repository: string;
  session: RegistrySession;
}

export const placesOf = (deps: AppDeps, targets: readonly Target[], signal: AbortSignal): Place[] =>
  targets.map(({ key, destination, repository }) => ({
    key,
    repository,
    session: sessionOf(deps, destination, signal),
  }));

export interface Wish {
  name: string;
  moves: boolean;
  /** What to do when a registry already gives this name to another image. */
  taken: "take" | "keep" | "refuse";
  /** A newer build has this name already, and keeps it. */
  late: boolean;
}

/**
 * What a build wants of each of its names, as things stand now. A version that a Git tag or a person asks for
 * has to be free, or already be this very image. One that a rule makes of a branch's commit was given when
 * that commit was built first, and stays. A name that moves goes to this image, wherever it led before: only
 * a name somebody typed, and that this panel never gave, needs them to say so.
 */
export function wishesOf(deps: Pick<AppDeps, "db">, build: BuildRow): Wish[] {
  return build.names.map(({ name, moves }) => {
    const known = findTag(deps.db, build.imageId, name);
    if (!moves || known?.moves === false) {
      const asked = build.refKind !== "branch" || build.chosen;
      return { name, moves: false, taken: asked ? "refuse" : "keep", late: false };
    }
    return {
      name,
      moves: true,
      taken: build.chosen && !build.replace && known === undefined ? "refuse" : "take",
      late: known !== undefined && known.rank > build.rank,
    };
  });
}

function refusal({ name, moves }: Wish, { key }: Place): AppError {
  return moves
    ? failure("name_taken", `${key} already gives the name ${name} to an image this panel didn't build.`, {
        name,
        repository: key,
      })
    : failure(
        "version_exists",
        `${key} already has ${name}, and it is another image. A version is never given twice.`,
        { name, repository: key },
      );
}

/** The first name that a registry gives to something else, when that is reason enough to give none. */
async function findRefused(
  places: readonly Place[],
  wishes: readonly Wish[],
  digest: string | null,
): Promise<{ wish: Wish; place: Place } | null> {
  const found = await Promise.all(
    places.map(async (place) => {
      for (const wish of wishes) {
        if (wish.taken === "refuse") {
          const there = await place.session.resolve(place.repository, wish.name);
          if (there !== null && there !== digest) {
            return { wish, place };
          }
        }
      }
      return null;
    }),
  );
  return found.find((each) => each !== null) ?? null;
}

/** Before anything is built: refuses what could not be named in the end. */
export async function assertGivable(
  places: readonly Place[],
  wishes: readonly Wish[],
  digest: string | null,
): Promise<void> {
  const refused = await findRefused(places, wishes, digest);
  if (refused !== null) {
    throw refusal(refused.wish, refused.place);
  }
}

export interface Given {
  names: ImageBuildName[];
  /** What kept some of them from being given. */
  problem: AppError | null;
}

const SAID: Readonly<Record<"done" | "kept", string>> = {
  done: "leads to this image",
  kept: "stays where it is",
};

/** Gives what can be given of one image's names, and tells what became of each in each registry. */
export async function give(
  places: readonly Place[],
  wishes: readonly Wish[],
  digest: string,
  log: (line: string) => void,
): Promise<Given> {
  const names = wishes.map(
    ({ name, moves }): ImageBuildName => ({
      name,
      moves,
      outcomes: Object.fromEntries(places.map(({ key }) => [key, "pending" as ImageNameOutcome])),
    }),
  );
  const outcomesOf = (wish: Wish) =>
    (names[wishes.indexOf(wish)] as ImageBuildName).outcomes as Record<string, ImageNameOutcome>;

  const refused = await findRefused(places, wishes, digest);
  if (refused !== null) {
    outcomesOf(refused.wish)[refused.place.key] = "refused";
    return { names, problem: refusal(refused.wish, refused.place) };
  }

  let problem: AppError | null = null;
  // The versions first: they are what a server is told to run.
  const inOrder = [...wishes].sort((one, other) => Number(one.moves) - Number(other.moves));
  for (const { key, repository, session } of places) {
    let broken: AppError | null = null;
    let manifest: Manifest | null = null;
    for (const wish of inOrder) {
      const outcomes = outcomesOf(wish);
      if (broken !== null) {
        outcomes[key] = "failed";
        continue;
      }
      try {
        outcomes[key] = await (async (): Promise<ImageNameOutcome> => {
          if (wish.late) {
            return "kept";
          }
          const there = await session.resolve(repository, wish.name, "pull,push");
          if (there === digest) {
            return "done";
          }
          if (there !== null && wish.taken === "keep") {
            return "kept";
          }
          manifest ??= await session.read(repository, digest, "pull,push");
          if (manifest === null) {
            throw new RegistryError("missing", key, `${key} no longer has this image.`);
          }
          await session.tag(repository, wish.name, manifest);
          return "done";
        })();
      } catch (error) {
        if (!(error instanceof RegistryError)) {
          throw error;
        }
        broken = registryProblem(error);
        outcomes[key] = "failed";
        log(`${key}:${wish.name} was not given: ${error.message}`);
        continue;
      }
      const outcome = outcomes[key];
      log(`${key}:${wish.name} ${SAID[outcome as "done" | "kept"]}`);
    }
    problem ??= broken;
  }
  return { names, problem };
}

const lanes = new WeakMap<AppDeps, Map<string, Lane>>();

/** One at a time for each image, so that two builds that end together can't cross. */
export function whileNaming<T>(
  deps: AppDeps,
  imageId: string,
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  const known = lanes.get(deps) ?? new Map<string, Lane>();
  lanes.set(deps, known);
  const lane = known.get(imageId) ?? new Lane();
  known.set(imageId, lane);
  return lane.run(signal, () => undefined, work);
}

/** Remembers the names that lead to an image from now on, with the place its build has among the others. */
export function rememberNames(
  deps: Pick<AppDeps, "db" | "now">,
  imageId: string,
  names: readonly ImageBuildName[],
  lead: { build: number; rank: number; digest: string; actorEmail: string | null },
): void {
  for (const { name, moves, outcomes } of names) {
    if (!Object.values(outcomes).includes("done")) {
      continue;
    }
    const known = findTag(deps.db, imageId, name);
    if (!moves && known?.digest === lead.digest) {
      // Given once, and by whoever gave it then.
      continue;
    }
    saveTag(deps.db, { imageId, name, moves, ...lead, updatedAt: new Date(deps.now()) });
  }
}
