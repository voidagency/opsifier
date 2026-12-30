import type { ImageProblem, ImageTrouble } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { getGithubStatus } from "../github/service";
import { isAway, type WorkContext } from "../nodes/work";
import { builderFor, nodeOfBuilder, noteAway, noteBuilder, serverOfBuilder, whyAway } from "./builders";
import { assertPanelRoom } from "./code";
import { checkDestination } from "./destinations";
import { buildServer } from "./link";
import { withDockerHub } from "./needs";
import { builderOrderOf, mirrorAccountOf } from "./plan";
import { problemOf } from "./problems";
import { readFor } from "./reading";
import {
  type BuilderRow,
  type DestinationRow,
  findBuilder,
  findDestination,
  findImageById,
  type ImageRow,
  listBuilders,
  listDestinations,
  listImages,
  listTroubles,
  type TroubleRow,
  updateImageRow,
} from "./repo";
import type { Placement } from "./run";
import { readRefs } from "./source";
import {
  endTrouble,
  hostOf,
  isLimit,
  isOfTheHost,
  limitIn,
  limitSubject,
  noteLook,
  noteTrouble,
  troubleId,
} from "./troubles";
import type { CheckOrder } from "./wire";

const MINUTE_MS = 60_000;
/** Between two looks at what doesn't work: less and less often, up to the last of these. */
const LOOKS_MS = [1, 2, 4, 8, 10].map((minutes) => minutes * MINUTE_MS);
/** How long builds keep away from a registry that turned one away. */
const LIMIT_MS = 30 * MINUTE_MS;
/** When a limit is forgotten that no build has met again since, nor gone by. */
const LIMIT_FORGOTTEN_MS = 2 * LIMIT_MS;

/** Something that keeps images from being built at this moment. */
export interface Standing extends Omit<ImageTrouble, "since" | "images"> {
  subject: string;
  /** The server it is about, for a trouble that is not the same everywhere. */
  server: string | null;
  /** Whether builds wait for it. A limit may be over by now: the next build finds out. */
  holds: boolean;
  since: Date;
  /** The images it holds, by project and name. */
  images: ImageRow[];
}

/** The registries of the panel an image goes to, and those whose private images it is built on. */
const registriesOf = ({ targets, reads }: ImageRow): string[] => [
  ...targets.map(({ destinationId }) => destinationId),
  ...reads,
];

/** A repository anybody may read goes on being read, whatever becomes of the panel's account. */
const heldByHost = ({ source, repositoryProblem }: ImageRow, host: string): boolean =>
  isOfTheHost(repositoryProblem) && hostOf(source) === host;

/** Whether a build of this image asks a registry for anything, or sends something there. */
const speaksTo = (
  image: ImageRow,
  address: string,
  destinations: readonly Pick<DestinationRow, "id" | "address">[],
): boolean =>
  image.bases.includes(address) ||
  destinations.some((each) => each.address === address && registriesOf(image).includes(each.id));

/** What a registry is called. With two accounts there it has two names, and neither is the one to say. */
export function registryNamed(
  address: string,
  destinations: readonly Pick<DestinationRow, "name" | "address">[],
): string {
  const [only, ...others] = destinations.filter((each) => each.address === address);
  return only === undefined || others.length > 0 ? address : only.name;
}

/** All that is known to be wrong, each with the images it is about. What is about none is nobody's trouble. */
export function knownTroubles(deps: AppDeps): Standing[] {
  const builders = listBuilders(deps.db);
  const away = new Map(
    builders.flatMap((builder) => {
      const why = whyAway(deps, nodeOfBuilder(deps, builder));
      return why === null ? [] : [[builder.id, why] as const];
    }),
  );
  const rows = listTroubles(deps.db).filter(({ kind, subject }) => kind !== "server" || !away.has(subject));
  if (rows.length === 0 && away.size === 0) {
    return [];
  }
  const images = listImages(deps.db);
  const destinations = listDestinations(deps.db);
  const builtBy = (id: string) => images.filter((image) => builderFor(builders, image)?.id === id);
  const serverName = (id: string) => {
    const builder = builders.find((each) => each.id === id);
    return builder === undefined ? undefined : serverOfBuilder(deps, builder);
  };
  const named: Record<
    TroubleRow["kind"],
    (subject: string) => { name: string | undefined; server?: string; images: ImageRow[] }
  > = {
    host: (host) => ({ name: host, images: images.filter((image) => heldByHost(image, host)) }),
    registry: (subject) => {
      const limit = limitIn(subject);
      if (limit === null) {
        return {
          name: destinations.find(({ id }) => id === subject)?.name,
          images: images.filter((image) => registriesOf(image).includes(subject)),
        };
      }
      const { address, builderId } = limit;
      return {
        name: registryNamed(address, destinations),
        server: serverName(builderId),
        images: builtBy(builderId).filter((image) => speaksTo(image, address, destinations)),
      };
    },
    server: (id) => ({ name: serverName(id), server: serverName(id), images: builtBy(id) }),
  };
  return [
    ...[...away].map(([subject, why]) => ({ kind: "server" as const, subject, holds: true, ...why })),
    ...rows.map(({ kind, subject, problem, since, lookedAt }) => ({
      kind,
      subject,
      holds: !isLimit(problem) || deps.now() - lookedAt.getTime() < LIMIT_MS,
      problem,
      since,
    })),
  ].flatMap(({ kind, subject, ...what }) => {
    const { name, server = null, images: about } = named[kind](subject);
    return name === undefined || about.length === 0
      ? []
      : [{ id: troubleId(kind, subject), kind, subject, name, server, images: about, ...what }];
  });
}

/** What is in the way now, each with the images it holds. */
export const standingTroubles = (deps: AppDeps): Standing[] =>
  knownTroubles(deps).filter(({ holds }) => holds);

/** An image was built and sent from a server: none of the registries it speaks to turns that one away any more. */
export function endLimits(deps: AppDeps, imageId: string, builderId: string): void {
  const image = findImageById(deps.db, imageId);
  const destinations = listDestinations(deps.db);
  for (const { kind, subject } of listTroubles(deps.db)) {
    const limit = kind === "registry" ? limitIn(subject) : null;
    if (
      limit !== null &&
      limit.builderId === builderId &&
      image !== undefined &&
      speaksTo(image, limit.address, destinations)
    ) {
      endTrouble(deps, kind, subject);
    }
  }
}

/** What this server alone can say of. All that is built there also takes room on the panel's, for its code. */
const OF_THE_SERVER: ReadonlySet<string> = new Set([
  "server_disk_low",
  "code_disk_low",
  "panel_disk_low",
  "server_cut_off",
  "builder_failed",
  "builder_too_large",
  "tool_missing",
]);
const OF_A_REGISTRY: ReadonlySet<string> = new Set([
  "registry_access",
  "registry_no_answer",
  "registry_refused",
  "image_not_sent",
  "base_image_refused",
]);
const OF_THE_CODE: ReadonlySet<string> = new Set(["repository_access", "repository_host_unreachable"]);

/**
 * Whether a build failed for something that other images need as well, which is then kept to be told once.
 * It is looked at again and never guessed: the panel signs in to the registries and reads the code itself.
 */
export async function isShared(
  deps: AppDeps,
  image: ImageRow,
  { builder }: Placement,
  error: unknown,
  signal: AbortSignal,
): Promise<boolean> {
  const problem = problemOf(error);
  if (OF_THE_SERVER.has(problem.code)) {
    noteTrouble(deps, "server", builder.id, problem);
    return true;
  }
  if (isLimit(problem)) {
    const registry = String(problem.params?.registry);
    noteTrouble(deps, "registry", limitSubject(registry, builder.id), problem);
    // Not only for what its Dockerfile names: BuildKit takes the program that reads it from a registry too.
    const bases = findImageById(deps.db, image.id)?.bases ?? [];
    updateImageRow(deps.db, image.id, { bases: [...new Set([...bases, registry])] });
    return true;
  }
  if (OF_A_REGISTRY.has(problem.code)) {
    const checked = await Promise.all(
      [...new Set(registriesOf(image))]
        .filter((id) => findDestination(deps.db, id) !== undefined)
        .map((id) => checkDestination(deps, id)),
    );
    return checked.some((destination) => destination.problem !== null);
  }
  if (!OF_THE_CODE.has(problem.code)) {
    return false;
  }
  try {
    await readFor(deps, [image], (remote) => readRefs(deps, remote, { signal }));
  } catch (cause) {
    signal.throwIfAborted();
    return isOfTheHost(problemOf(cause));
  }
  // It answers by now.
  return problem.code === "repository_host_unreachable";
}

/** Everything any of the images built on a server has it speak to. */
function needsOf(deps: AppDeps, builder: BuilderRow): CheckOrder {
  const builders = listBuilders(deps.db);
  const images = listImages(deps.db).filter((image) => builderFor(builders, image)?.id === builder.id);
  const order = builderOrderOf(deps, builder);
  const addresses = new Set(
    images.flatMap(registriesOf).flatMap((id) => findDestination(deps.db, id)?.address ?? []),
  );
  return {
    builder: order,
    platform: null,
    accounts: mirrorAccountOf(deps, builder),
    registries: withDockerHub(
      [...addresses].map((address) => ({ address })),
      order.mirror,
    ).map(({ address }) => ({ address })),
  };
}

/** What a look came to. `away`: there was nobody to ask, and what is known stands. */
type Look = ImageProblem | "works" | "away";

async function lookAt(
  deps: AppDeps,
  { kind, subject, problem }: TroubleRow,
  ctx: WorkContext,
): Promise<Look> {
  if (kind === "registry") {
    return isLimit(problem) || findDestination(deps.db, subject) === undefined
      ? "works"
      : ((await checkDestination(deps, subject)).problem ?? "works");
  }
  if (kind === "host") {
    const [image] = listImages(deps.db).filter((each) => heldByHost(each, subject));
    if (image === undefined) {
      return "works";
    }
    try {
      await readFor(deps, [image], (remote) => readRefs(deps, remote, { signal: ctx.signal }));
      return "works";
    } catch (error) {
      ctx.signal.throwIfAborted();
      const found = problemOf(error);
      return isOfTheHost(found) ? found : "works";
    }
  }
  const builder = findBuilder(deps.db, subject);
  if (builder === undefined) {
    return "works";
  }
  const node = nodeOfBuilder(deps, builder);
  if (whyAway(deps, node) !== null) {
    return "away";
  }
  try {
    noteBuilder(deps, builder.id, await buildServer(deps, node).check(needsOf(deps, builder), ctx));
    await assertPanelRoom(deps, ctx.signal);
    return "works";
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (isAway(error) && node !== null) {
      noteAway(deps, node.id);
      return "away";
    }
    return problemOf(error);
  }
}

function isDue(deps: AppDeps, { kind, subject, problem, looks, lookedAt }: TroubleRow): boolean {
  const wait = isLimit(problem) ? LIMIT_FORGOTTEN_MS : (LOOKS_MS[Math.min(looks, LOOKS_MS.length - 1)] ?? 0);
  if (deps.now() - lookedAt.getTime() >= wait) {
    return true;
  }
  // Somebody has just seen to the panel's account.
  const { updatedAt } = getGithubStatus(deps);
  return (
    kind === "host" &&
    subject === "github.com" &&
    updatedAt !== null &&
    Date.parse(updatedAt) > lookedAt.getTime()
  );
}

/** Looks again at whatever was in the way, when its time has come, and lets go of what works again. */
export async function lookAtTroubles(deps: AppDeps, signal: AbortSignal): Promise<void> {
  const ctx = { signal, log: (line: string) => deps.logger.debug({ line }, "Looking at what builds need") };
  for (const row of listTroubles(deps.db)) {
    if (!isDue(deps, row)) {
      continue;
    }
    const look = await lookAt(deps, row, ctx);
    signal.throwIfAborted();
    if (look === "works") {
      endTrouble(deps, row.kind, row.subject);
    } else if (look !== "away") {
      noteLook(deps, row, look);
    }
  }
}
