import {
  type ImagesToPull,
  type ImagesToPullFields,
  type ImageToPull,
  MAX_REGISTRY_TAGS,
  REGISTRY_PAGE_SIZE,
  type RegistryShare,
  type RegistryShares,
  type RegistryToPull,
  type SavedRegistryShares,
  type SaveRegistryShareFields,
  type TagsToPull,
  type TagsToPullFields,
} from "@opsifier/contract";
import type { AppDeps } from "../../../core/context";
import { conflict, forbidden, notFound, serviceUnavailable } from "../../../core/errors";
import { type Access, canSeeProject, hasProjectLevel, meetsLevel } from "../../access/rules";
import { assertSameVersion } from "../../nodes/exchange";
import { findNode } from "../../nodes/repo";
import { findProject, listProjects } from "../../projects/repo";
import type { ServiceTarget } from "../../services/service";
import type { ServerId } from "../copies/servers";
import { identify } from "../copies/service";
import { openSwitchOf } from "../copies/switches";
import { registrySwitching } from "../record";
import { registryKeeperOf } from "./keeper";
import { covers, hostsOf, isFor, type KnownRegistry, knownRegistries, openTo } from "./known";
import { assertRoom, type ImageUse, type ToldRegistry } from "./operations";
import { addressOf, rightTo } from "./right";
import { allServers, askOf, tryOn } from "./servers";

interface Placed {
  registry: ToldRegistry;
  server: ServerId;
}

/** A registry as its server describes it now, whichever that is. */
async function placedAt(deps: AppDeps, target: ServiceTarget): Promise<Placed> {
  const { id, server } = identify(deps, target);
  const { registries } = await askOf(deps, server, "tell", {});
  const registry = registries.find((one) => one.id === id);
  if (registry === undefined) {
    throw notFound("This service is not a registry.");
  }
  return { registry, server };
}

/** Whether an account works on every project there is, and on those there will be. */
function worksEverywhere(access: Access): boolean {
  if (access.projects === null) {
    return true;
  }
  const role = access.principal.user.allProjectsRole;
  return !access.scoped && role !== null && meetsLevel(role, "operator");
}

/** The images of a registry its services take without a password of their own, by the service. */
class Uses {
  private readonly byService = new Map<string, ImageUse[]>();

  constructor(
    private readonly deps: Pick<AppDeps, "db">,
    private readonly registry: Pick<KnownRegistry, "shares">,
    readonly all: readonly ImageUse[],
  ) {
    for (const use of all) {
      const key = `${use.project}/${use.service}`;
      this.byService.set(key, [...(this.byService.get(key) ?? []), use]);
    }
  }

  at(host: string): number {
    return [...this.byService.values()].filter((uses) => uses.some((use) => use.host === host)).length;
  }

  of(index: number): Pick<RegistryShare, "services" | "relying"> {
    const { shares } = this.registry;
    const opens = (share: KnownRegistry["shares"][number] | undefined, { project, image }: ImageUse) =>
      share !== undefined && isFor(share, findProject(this.deps.db, project)) && covers(share.images, image);
    const counted = [...this.byService.values()]
      .map((uses) => uses.filter((use) => !use.own && opens(shares[index], use)))
      .filter((uses) => uses.length > 0);
    const isAlone = (use: ImageUse) => !shares.some((share, other) => other !== index && opens(share, use));
    return {
      services: counted.length,
      relying: counted.filter((uses) => uses.some(isAlone)).length,
    };
  }
}

async function usesOf(deps: AppDeps, registry: ToldRegistry): Promise<{ uses: Uses; missing: string[] }> {
  const hosts = registry.addresses.map(({ host }) => host);
  const answers = await Promise.all(
    allServers(deps).map(async (server) => ({
      server,
      answer: await tryOn(deps, server, "uses", { hosts }),
    })),
  );
  return {
    uses: new Uses(
      deps,
      registry,
      answers.flatMap(({ answer }) => answer?.uses ?? []),
    ),
    missing: answers.flatMap(({ server, answer }) =>
      answer === null && server !== null ? [findNode(deps.db, server)?.name ?? server] : [],
    ),
  };
}

/** Which projects a registry is open to, and how many of their services count on that. */
export async function describeShares(
  deps: AppDeps,
  access: Access,
  target: ServiceTarget,
  { registry }: Pick<Placed, "registry">,
): Promise<RegistryShares> {
  const { uses, missing } = await usesOf(deps, registry);
  const alive = registry.shares.flatMap((share, index): RegistryShare[] =>
    share.project === null || isFor(share, findProject(deps.db, share.project))
      ? [{ project: share.project, images: share.images, ...uses.of(index) }]
      : [],
  );
  const shares = alive.filter(({ project }) => project === null || canSeeProject(access, project));
  const mayChange =
    registry.copyOf === null &&
    access.principal.kind === "session" &&
    hasProjectLevel(access, target.projectName, "maintainer");
  return {
    shares,
    hidden: alive.length - shares.length,
    addresses: registry.addresses.map(({ host }) => ({ host, services: uses.at(host) })),
    missing,
    projects: mayChange
      ? listProjects(deps.db)
          .map(({ name }) => name)
          .filter((name) => hasProjectLevel(access, name, "operator"))
      : [],
    everywhere: mayChange && worksEverywhere(access),
  };
}

export const listShares = async (
  deps: AppDeps,
  access: Access,
  target: ServiceTarget,
): Promise<RegistryShares> => describeShares(deps, access, target, await placedAt(deps, target));

/**
 * What somebody opens is theirs to work on at both ends: they maintain the registry, which is asked before
 * this, and work on the project. Closing takes nothing but the first.
 */
function assertMayOpen(deps: AppDeps, access: Access, { project, images }: SaveRegistryShareFields): void {
  if (project !== null && (findProject(deps.db, project) === undefined || !canSeeProject(access, project))) {
    throw notFound("No such project.");
  }
  if (images.length === 0) {
    return;
  }
  if (project === null ? !worksEverywhere(access) : !hasProjectLevel(access, project, "operator")) {
    throw forbidden(
      "registry_share_forbidden",
      project === null
        ? "Only somebody who works on every project can open a registry to all of them."
        : "Only somebody who works on that project can open a registry to it.",
    );
  }
}

/** Says in both projects what was opened or closed, and to neither who the other is. */
export function recordShare(
  deps: AppDeps,
  target: ServiceTarget,
  address: string,
  { project, images }: SaveRegistryShareFields,
  actorEmail: string | undefined,
): void {
  const verb = images.length === 0 ? "Close" : "Open";
  const type = "registry.share";
  const registry = `${target.projectName}/${target.serviceName}`;
  if (project === null) {
    const what = images.length === 0 ? "" : `, for ${images.join(", ")}`;
    deps.actions.record({
      type,
      title: `${verb} ${registry} to every project${what}`,
      ...target,
      actorEmail,
    });
    return;
  }
  // Those who see one of the two projects may have no part in the other, and learn nothing of it here.
  deps.actions.record({ type, title: `${verb} ${registry} to another project`, ...target, actorEmail });
  deps.actions.record({
    type,
    title:
      images.length === 0
        ? `Close ${address} to this project`
        : `Open ${images.join(", ")} of ${address} to this project`,
    projectName: project,
    actorEmail,
  });
}

/** Opens a registry to a project or to all of them, changes what it opens, or closes it again. */
export async function saveShare(
  deps: AppDeps,
  access: Access,
  target: ServiceTarget,
  request: SaveRegistryShareFields,
  actorEmail: string | undefined,
): Promise<SavedRegistryShares> {
  const { registry, server } = await placedAt(deps, target);
  const taking = openSwitchOf(deps.db, registry.id);
  if (taking !== undefined && taking.step !== "fill") {
    // Its server refuses this too, for as long as nobody pushes, and a refusal loses its reason on the way.
    throw registrySwitching(target.projectName, target.serviceName);
  }
  if (registry.copyOf !== null) {
    const original = `${registry.copyOf.project}/${registry.copyOf.service}`;
    throw conflict(
      "registry_is_copy",
      `${target.projectName}/${target.serviceName} is a copy of ${original}, and has what that one has. Change it there: the copy goes by the same once it takes its place.`,
      undefined,
      { service: target.serviceName, original },
    );
  }
  const node = server === null ? undefined : findNode(deps.db, server);
  if (node !== undefined) {
    assertSameVersion(deps, node);
  }
  assertMayOpen(deps, access, request);
  if (request.images.length > 0) {
    // Its server checks too, and a refusal loses its reason on the way from there.
    assertRoom([...registry.shares.filter(({ project }) => project !== request.project), request]);
  }

  const since = new Date(deps.now()).toISOString();
  const changed = await registryKeeperOf(deps).change(server, () =>
    askOf(deps, server, "share", { id: registry.id, ...request, since }),
  );
  if (changed.registry === null) {
    throw notFound("This service is not a registry.");
  }
  recordShare(deps, target, hostsOf(registry)[0] ?? "a registry of this panel", request, actorEmail);
  return {
    ...(await describeShares(deps, access, target, { registry: changed.registry })),
    settings: changed.settings,
  };
}

/** The registries a project can take images from, as far as this panel knows. */
function registriesOpenTo(
  deps: AppDeps,
  project: string,
): Array<{ registry: KnownRegistry; patterns: string[] }> {
  return knownRegistries(deps).flatMap((registry) => {
    const patterns = openTo(deps.db, registry, project);
    return patterns.length === 0 ? [] : [{ registry, patterns }];
  });
}

const latestFirst = (one: ImageToPull, other: ImageToPull): number =>
  (other.pushedAt ?? "").localeCompare(one.pushedAt ?? "") || one.image.localeCompare(other.image, "en");

/**
 * What a project can take from the registries of this panel, wherever they are. One that does not answer is
 * said to, and keeps nobody from the others.
 */
export async function listImagesToPull(
  deps: AppDeps,
  access: Access,
  project: string,
  { search, page }: ImagesToPullFields,
): Promise<ImagesToPull> {
  const answers = await Promise.all(
    registriesOpenTo(deps, project).map(async ({ registry, patterns }) => {
      const [address = null] = hostsOf(registry);
      const isKnown = canSeeProject(access, registry.project);
      const about = {
        address,
        project: isKnown ? registry.project : null,
        service: isKnown ? registry.service : null,
      };
      if (address === null) {
        const state: RegistryToPull["state"] = "no-address";
        return { about: { ...about, state }, images: [], partial: false };
      }
      const answer = await tryOn(deps, registry.node, "images", { id: registry.id, patterns });
      const images = (answer?.images ?? []).map(
        ({ name, newestTag, pushedAt }): ImageToPull => ({
          image: `${address}/${name}`,
          newestTag,
          pushedAt,
        }),
      );
      return {
        about: { ...about, state: answer?.state ?? ("silent" as const) },
        images,
        partial: answer?.partial ?? false,
      };
    }),
  );
  const all = answers.flatMap(({ images }) => images);
  const wanted = search.toLowerCase();
  const found = all.filter(({ image }) => image.includes(wanted)).sort(latestFirst);
  const start = (page - 1) * REGISTRY_PAGE_SIZE;
  return {
    images: found.slice(start, start + REGISTRY_PAGE_SIZE),
    page,
    found: found.length,
    total: all.length,
    partial: answers.some(({ partial }) => partial),
    registries: answers.map(({ about }) => about),
  };
}

/** The versions of an image a project can take. Of any other, it is only said that there is none. */
export async function listTagsToPull(
  deps: AppDeps,
  project: string,
  { image, page }: TagsToPullFields,
): Promise<TagsToPull> {
  const missing = notFound("There is no such image for this project.");
  const named = addressOf(image);
  const right = rightTo(deps, project, image);
  if (named === null || right.kind !== "open" || `${named.address}/${named.image}` !== image) {
    throw missing;
  }
  const { registry } = right;
  const answer = await tryOn(deps, registry.node, "tags", { id: registry.id, image: right.image });
  if (answer === null || answer.state !== "answering") {
    throw serviceUnavailable(
      "registry_unreachable",
      "The registry does not answer. Check that it is running, then try again.",
    );
  }
  if (answer.tags.length === 0) {
    throw missing;
  }
  const start = (page - 1) * REGISTRY_PAGE_SIZE;
  return {
    image,
    tags: answer.tags
      .slice(0, MAX_REGISTRY_TAGS)
      .slice(start, start + REGISTRY_PAGE_SIZE)
      .map(({ tag, digest, bytes, pushedAt, platforms }) => ({ tag, digest, bytes, pushedAt, platforms })),
    page,
    found: answer.tags.length,
    total: answer.total,
  };
}
