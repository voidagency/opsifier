import { type ImageUser, type ImageUsers, imageUsers } from "@opsifier/contract";
import type { Context } from "hono";
import type { AppDeps, AppEnv } from "../../core/context";
import { DockerDriverError } from "../../core/docker";
import { requestAccess } from "../access/guard";
import { type Access, canSeeProject } from "../access/rules";
import { askNodes, nodesKnowing } from "../nodes/gather";
import { hasJoined } from "../nodes/manager";
import { listNodeRows } from "../nodes/repo";
import { qualifiedName } from "../services/compile";
import { listServiceRecords, type ServiceRecord } from "../services/repo";
import { dockerFailure } from "../services/service";

interface Reference {
  /** With its registry's address, and without the rest. */
  image: string;
  tag: string | null;
  digest: string | null;
}

/** `address/name:tag@digest`, taken apart. One that names neither tag nor digest means `latest`. */
export function readReference(reference: string): Reference {
  const [name = "", digest = null] = reference.split("@", 2);
  const colon = name.lastIndexOf(":");
  const hasTag = colon > name.lastIndexOf("/");
  return {
    image: (hasTag ? name.slice(0, colon) : name).toLowerCase(),
    tag: hasTag ? name.slice(colon + 1) : digest === null ? "latest" : null,
    digest,
  };
}

/** What a service is set to run, what it was last deployed with, and what the containers of a stack run. */
function referencesOf(record: ServiceRecord, containers: ReadonlyMap<string, string[]>): string[] {
  const { source } = record.spec;
  return [
    ...(source?.type === "image" ? [source.image] : []),
    ...(record.deployed === null ? [] : [record.deployed.image]),
    ...(containers.get(qualifiedName(record.projectName, record.name)) ?? []),
  ];
}

async function stackImages(deps: Pick<AppDeps, "docker">): Promise<Map<string, string[]>> {
  try {
    const images = new Map<string, string[]>();
    for (const { project, image } of await deps.docker.listComposeContainers()) {
      images.set(project, [...(images.get(project) ?? []), image]);
    }
    return images;
  } catch (error) {
    // Leaving the stacks out without a word would say that none of them uses it.
    throw error instanceof DockerDriverError ? dockerFailure(error) : error;
  }
}

/** The services of this server that use an image, under any of the names it is given. */
export async function imageUsersHere(
  deps: Pick<AppDeps, "db" | "docker">,
  access: Access,
  names: readonly string[],
): Promise<Pick<ImageUsers, "users" | "hidden">> {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  const containers = await stackImages(deps);
  const users: ImageUser[] = [];
  let hidden = 0;
  for (const record of listServiceRecords(deps.db)) {
    const used = new Map<string | null, Reference>();
    for (const reference of referencesOf(record, containers).map(readReference)) {
      if (wanted.has(reference.image)) {
        used.set(reference.tag ?? reference.digest, reference);
      }
    }
    if (used.size === 0) {
      continue;
    }
    if (!canSeeProject(access, record.projectName)) {
      hidden += 1;
      continue;
    }
    for (const { tag, digest } of used.values()) {
      users.push({ projectName: record.projectName, serviceName: record.name, tag, digest, node: null });
    }
  }
  return { users, hidden };
}

/** Those of this server and of every node the caller has a part in. */
export async function imageUsersEverywhere(
  deps: AppDeps,
  c: Context<AppEnv>,
  names: readonly string[],
): Promise<ImageUsers> {
  const nodes = nodesKnowing(deps, c);
  const [own, answers] = await Promise.all([
    imageUsersHere(deps, requestAccess(deps, c), names),
    askNodes(deps, c, nodes, imageUsers),
  ]);
  return {
    users: [
      ...own.users,
      ...answers.flatMap(({ node, value }) =>
        (value?.users ?? []).map((user) => ({ ...user, node: node.name })),
      ),
    ],
    hidden: answers.reduce((total, { value }) => total + (value?.hidden ?? 0), own.hidden),
    missing: answers.flatMap(({ node, value }) => (value === null ? [node.name] : [])),
    unasked: listNodeRows(deps.db).filter(hasJoined).length > nodes.length,
  };
}
