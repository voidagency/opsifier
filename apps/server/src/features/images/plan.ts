import {
  type BuiltRefKind,
  commitImageName,
  type EnvPair,
  type ImageBuildName,
  type ImageRecipe,
  type ImageSource,
  looksLikeVersion,
  parseEnvText,
  planRef,
  type RepositoryRef,
} from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import type { StoredImageRule } from "../../core/db/schema";
import type { BuildRegistryAccount } from "../service-tabs/source/build/environment";
import { openEnv } from "../services/env-store";
import { accountOf } from "./destinations";
import {
  type BuilderRow,
  type BuildRow,
  type DestinationRow,
  findDestination,
  findTag,
  type ImageRow,
} from "./repo";
import { IMAGE_SECRET_CONTEXT } from "./sealing";
import { sourceKey } from "./source";
import type { BuilderOrder } from "./wire";

const CONTENT_CONTEXT = "image-content";

export interface Target {
  /** `docker.io/team/app`, which is how what became of a name there is filed. */
  key: string;
  destination: DestinationRow;
  repository: string;
}

export function targetsOf(deps: Pick<AppDeps, "db">, image: Pick<ImageRow, "targets">): Target[] {
  return image.targets.flatMap(({ destinationId, repository }) => {
    const destination = findDestination(deps.db, destinationId);
    return destination === undefined
      ? []
      : [{ key: `${destination.address}/${repository}`, destination, repository }];
  });
}

/** What a server's builder may take, as that server is told. */
export const builderOrderOf = (deps: Pick<AppDeps, "db">, builder: BuilderRow): BuilderOrder => ({
  cpus: builder.cpus,
  memoryMb: builder.memoryMb,
  cacheGb: builder.cacheGb,
  mirror: builder.mirrorId === null ? null : (findDestination(deps.db, builder.mirrorId)?.address ?? null),
});

/** The account of the mirror a server asks first, to start its builder with. */
export function mirrorAccountOf(
  deps: Pick<AppDeps, "db" | "secrets">,
  { mirrorId }: BuilderRow,
): BuildRegistryAccount[] {
  const mirror = mirrorId === null ? undefined : findDestination(deps.db, mirrorId);
  return mirror === undefined ? [] : [accountOf(deps, mirror)];
}

/** The recipe a rule ends up with: its own words where it has some, and the image's everywhere else. */
export const recipeOf = (
  image: ImageRecipe,
  rule?: Pick<StoredImageRule, "dockerfile" | "context" | "stage">,
): ImageRecipe => ({
  dockerfile: rule?.dockerfile ?? image.dockerfile,
  context: rule?.context ?? image.context,
  stage: rule?.stage ?? image.stage,
});

/** What a build is asked to do, as its row says it. */
export type Plan = Pick<
  BuildRow,
  "ruleId" | "dockerfile" | "context" | "stage" | "names" | "repositories" | "platform"
>;

export interface Asked {
  ref: { kind: BuiltRefKind; name: string };
  commit: string;
  /** The names somebody chose, in place of those of the rules. */
  chosen: readonly string[] | null;
  /** For a commit nobody chose a name for: the rule it is built by, and the number its build has. */
  own?: { ruleId: string | null; number: number };
}

/** A name nobody has given anywhere yet. */
export const pendingName = (
  name: string,
  moves: boolean,
  repositories: readonly string[],
): ImageBuildName => ({
  name,
  moves,
  outcomes: Object.fromEntries(repositories.map((key) => [key, "pending" as const])),
});

/**
 * What the image's settings of now make of a branch, a tag or a commit. Null when no rule takes it and
 * nobody chose a name. A rule that takes it lends its recipe, chosen names or not. A commit found where a rule
 * takes a branch or a tag is built by that rule, under a name of its own.
 */
export function planBuild(
  deps: Pick<AppDeps, "db">,
  image: ImageRow,
  { ref, commit, chosen, own }: Asked,
): Plan | null {
  const { kind, name } = ref;
  const taken = kind === "commit" ? null : planRef(image.rules, { kind, name, commit } as RepositoryRef);
  const rule = taken === null ? image.rules.find(({ id }) => id === own?.ruleId) : image.rules[taken.rule];
  const repositories = targetsOf(deps, image).map(({ key }) => key);
  const given =
    kind === "commit" && own !== undefined && rule !== undefined
      ? [{ name: commitImageName(commit, own.number), moves: false }]
      : (taken?.names ?? []);
  const names =
    chosen === null
      ? given.map((each) => pendingName(each.name, each.moves, repositories))
      : [...new Set(chosen)].map((each) => pendingName(each, !isVersion(deps, image, each), repositories));
  return names.length === 0
    ? null
    : {
        ...recipeOf(image, rule),
        ruleId: rule?.id ?? null,
        names,
        repositories,
        platform: image.platform,
      };
}

/** Whether a name somebody typed says which code it holds: by the rules, or because it was given as one. */
export const isVersion = (deps: Pick<AppDeps, "db">, image: ImageRow, name: string): boolean =>
  looksLikeVersion(image.rules, name) || findTag(deps.db, image.id, name)?.moves === false;

/** The image's own arguments, and those of the rule, which win. */
export function argumentsOf(
  deps: Pick<AppDeps, "secrets">,
  image: Pick<ImageRow, "sealedArguments" | "rules">,
  ruleId: string | null,
): EnvPair[] {
  const rule = image.rules.find(({ id }) => id === ruleId);
  const values = new Map<string, string>();
  for (const sealed of [image.sealedArguments, rule?.sealedArguments ?? ""]) {
    for (const { key, value } of parseEnvText(openEnv(deps, sealed))) {
      values.set(key, value);
    }
  }
  return [...values].map(([key, value]) => ({ key, value }));
}

/** The secrets a build is given. Some are for those of a Git tag alone, whose names are told apart. */
export function secretsOf(
  deps: Pick<AppDeps, "secrets">,
  { secrets }: Pick<ImageRow, "secrets">,
  kind: BuiltRefKind,
): { given: EnvPair[]; withheld: string[] } {
  const given: EnvPair[] = [];
  const withheld: string[] = [];
  for (const [key, { sealed, tagsOnly }] of Object.entries(secrets)) {
    if (tagsOnly && kind !== "tag") {
      withheld.push(key);
    } else {
      given.push({ key, value: deps.secrets.unseal(sealed, IMAGE_SECRET_CONTEXT) });
    }
  }
  return { given, withheld };
}

/**
 * One word for everything that decides what is in an image besides its commit. It is worked out with this
 * panel's own key, so it gives away nothing of the values in it. A version is never what a branch gave: what
 * a branch left in a cache can be in there.
 */
export function contentKeyOf(
  deps: Pick<AppDeps, "secrets">,
  source: ImageSource,
  recipe: ImageRecipe & { platform: string; refKind: BuiltRefKind },
  given: { arguments: readonly EnvPair[]; secrets: readonly EnvPair[] },
): string {
  const sorted = (pairs: readonly EnvPair[]) =>
    pairs.map(({ key, value }) => [key, value]).sort(([one = ""], [other = ""]) => (one < other ? -1 : 1));
  return deps.secrets.fingerprint(
    JSON.stringify([
      sourceKey(source),
      recipe.dockerfile,
      recipe.context,
      recipe.stage,
      recipe.platform,
      sorted(given.arguments),
      sorted(given.secrets),
      recipe.refKind === "tag",
    ]),
    CONTENT_CONTEXT,
  );
}
