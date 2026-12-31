import { planRef, type RepositoryRef, SHORT_COMMIT_CHARS } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { conflict } from "../../core/errors";
import { readFor } from "./reading";
import { findBuiltRef, type ImageRow, listKnownRefs } from "./repo";
import { readRefs, repositoryOf, sourceKey } from "./source";

/** Where a commit was found, and the rule that takes what is there. */
export interface Followed {
  kind: RepositoryRef["kind"];
  name: string;
  ruleId: string;
}

type Place = Pick<RepositoryRef, "kind" | "name">;

/** The one whose rule comes first, among those the rules of the image take. A branch goes before a tag. */
function firstTaken({ rules }: ImageRow, commit: string, places: readonly Place[]): Followed | null {
  const taken = places.flatMap(({ kind, name }) => {
    const rule = planRef(rules, { kind, name, commit })?.rule;
    return rule === undefined ? [] : [{ kind, name, rule }];
  });
  const [first] = taken.sort(
    (one, other) =>
      one.rule - other.rule ||
      one.kind.localeCompare(other.kind, "en") ||
      one.name.localeCompare(other.name, "en"),
  );
  const ruleId = first === undefined ? undefined : rules[first.rule]?.id;
  return first === undefined || ruleId === undefined ? null : { kind: first.kind, name: first.name, ruleId };
}

/** The branches and tags this panel has seen lead to a commit, the last time it looked or when it built it. */
function seenAt(deps: Pick<AppDeps, "db">, image: ImageRow, commit: string): Place[] {
  const known =
    image.knownRepository === sourceKey(image.source)
      ? listKnownRefs(deps.db, image.id).filter((ref) => ref.commit === commit || ref.movedTo === commit)
      : [];
  const built = findBuiltRef(deps.db, image.id, repositoryOf(image.source), commit);
  return [
    ...known,
    ...(built === undefined || built.refKind === "commit"
      ? []
      : [{ kind: built.refKind, name: built.refName }]),
  ];
}

/**
 * Where a commit is, or was when this panel looked: at the end of a branch or of a tag that the rules of the
 * image take. Any other commit was never meant to be built, such as one that somebody proposes and that nobody
 * has accepted yet.
 */
export async function whereFollowed(
  deps: AppDeps,
  image: ImageRow,
  commit: string,
  reading: { kept: boolean },
): Promise<Followed> {
  const seen = firstTaken(image, commit, seenAt(deps, image, commit));
  if (seen !== null) {
    return seen;
  }
  const { refs } = await readFor(deps, [image], (remote) => readRefs(deps, remote), reading);
  const now = firstTaken(
    image,
    commit,
    refs.filter((ref) => ref.commit === commit),
  );
  if (now === null) {
    throw conflict(
      "commit_not_followed",
      `No branch and no tag that the rules of this image take leads to ${commit.slice(0, SHORT_COMMIT_CHARS)}. If it was just merged, the repository this panel reads may not have it yet.`,
      undefined,
      { commit: commit.slice(0, SHORT_COMMIT_CHARS) },
    );
  }
  return now;
}
