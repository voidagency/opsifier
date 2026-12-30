import { type ImageUser, type ImageUsers, imageUsers } from "@opsifier/contract";
import type { Context } from "hono";
import type { AppDeps, AppEnv } from "../../core/context";
import { DockerDriverError } from "../../core/docker";
import { requestAccess } from "../access/guard";
import { type Access, canSeeProject } from "../access/rules";
import { stackEnvPairs } from "../compose/deploy";
import { stackChildren } from "../compose/inspect";
import { currentContent } from "../compose/service";
import { askNodes, nodesKnowing } from "../nodes/gather";
import { hasJoined } from "../nodes/manager";
import { listNodeRows } from "../nodes/repo";
import { listReleaseImages } from "../releases/repo";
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

/** `$NAME`, `${NAME}`, and `${NAME:-this}` for one that may not be set. */
const VARIABLE = /\$\{([A-Za-z_]\w*)(?:(:?-)([^}]*)|:?\?[^}]*)?\}|\$([A-Za-z_]\w*)/g;

/** What a stack's file writes, with the variables it is given. One that is not known stays as it is written. */
export const fillIn = (written: string, values: ReadonlyMap<string, string>): string =>
  written.replace(
    VARIABLE,
    (variable: string, braced?: string, _operator?: string, otherwise?: string, bare?: string) =>
      values.get(braced ?? bare ?? "") || (otherwise ?? variable),
  );

/**
 * The same for an image as a stack's file writes it, where a part can be left to a variable. The address then
 * says nothing, a tag can be any, and a name that is not all there can't be told.
 */
export function readStackReference(written: string): Reference | null {
  const reference = written.replace(/^\$(?:\{[^}]*\}|\w+)\//, "");
  const variable = reference.indexOf("$");
  if (variable === -1) {
    return readReference(reference);
  }
  const before = reference.slice(0, variable);
  const { image } = readReference(`${before}x`);
  return /^[:@]/.test(before.slice(image.length)) ? { image, tag: null, digest: null } : null;
}

/** An image a service needs, and whether it only kept it to go back to. */
export interface Need extends Reference {
  kept: boolean;
}

/** `name:tag@digest` from the name an image was asked for under and what the registry said it was. */
const pinned = (image: string, digest: string | null): string => {
  const [, exactly] = digest?.split("@", 2) ?? [];
  return exactly === undefined ? image : `${image.split("@", 1)[0]}@${exactly}`;
};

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

/** The variables a stack is given, by their names. */
export function valuesOf(deps: Pick<AppDeps, "db" | "secrets">, record: ServiceRecord): Map<string, string> {
  try {
    const target = { projectName: record.projectName, serviceName: record.name };
    return new Map(stackEnvPairs(deps, target, record).pairs.map(({ key, value }) => [key, value]));
  } catch {
    // Its next deployment says what is wrong with them.
    return new Map();
  }
}

/** What the containers of a stack run, and what its file names, which may never have been deployed. */
async function stackNeeds(
  deps: Pick<AppDeps, "config" | "db" | "secrets">,
  record: ServiceRecord,
  containers: readonly string[],
): Promise<Reference[]> {
  const { projectName, name, spec } = record;
  if (spec.compose === null) {
    return [];
  }
  const running = containers.map(readReference);
  const file = await currentContent(deps, { projectName, serviceName: name }, spec.compose);
  const written = stackChildren(file ?? "").flatMap(({ image }) =>
    typeof image === "string" ? [image] : [],
  );
  const values = written.some((image) => image.includes("$")) ? valuesOf(deps, record) : new Map();
  const named = written
    .map((image) => readStackReference(fillIn(image, values)))
    .filter((reference) => reference !== null);
  const isAny = ({ tag, digest }: Reference) => tag === null && digest === null;
  // What a variable stands for is known once a container was made with it.
  return [
    ...running,
    ...named.filter((one) => !isAny(one) || !running.some(({ image }) => image === one.image)),
  ];
}

const nameOf = ({ image, tag, digest }: Reference): string => `${image} ${tag ?? ""} ${digest ?? ""}`;

/**
 * What each service of this server needs to be found in a registry: what it is set to run, what it runs, and
 * the versions it kept to go back to.
 */
export async function listNeeds(
  deps: Pick<AppDeps, "config" | "db" | "docker" | "secrets">,
): Promise<Array<{ record: ServiceRecord; needs: Need[] }>> {
  const containers = await stackImages(deps);
  const releases = new Map<string, Reference[]>();
  for (const { serviceId, image, digest } of listReleaseImages(deps.db)) {
    releases.set(serviceId, [...(releases.get(serviceId) ?? []), readReference(pinned(image, digest))]);
  }
  return Promise.all(
    listServiceRecords(deps.db).map(async (record) => {
      const { source } = record.spec;
      const { deployed } = record;
      const stack = containers.get(qualifiedName(record.projectName, record.name)) ?? [];
      const inUse = [
        ...(source?.type === "image" ? [readReference(source.image)] : []),
        ...(deployed === null ? [] : [readReference(pinned(deployed.image, deployed.digest))]),
        ...(await stackNeeds(deps, record, stack)),
      ];
      const needs = new Map<string, Need>();
      for (const [references, kept] of [
        [inUse, false],
        [releases.get(record.id ?? "") ?? [], true],
      ] as const) {
        for (const reference of references) {
          const name = nameOf(reference);
          needs.set(name, needs.get(name) ?? { ...reference, kept });
        }
      }
      return { record, needs: [...needs.values()] };
    }),
  );
}

/** The services of this server that use an image, under any of the names it is given. */
export async function imageUsersHere(
  deps: Pick<AppDeps, "config" | "db" | "docker" | "secrets">,
  access: Access,
  names: readonly string[],
): Promise<Pick<ImageUsers, "users" | "hidden">> {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  const users: ImageUser[] = [];
  let hidden = 0;
  for (const { record, needs } of await listNeeds(deps)) {
    const used = needs.filter(({ image }) => wanted.has(image));
    if (used.length === 0) {
      continue;
    }
    if (!canSeeProject(access, record.projectName)) {
      hidden += 1;
      continue;
    }
    for (const { tag, digest, kept } of used) {
      users.push({
        projectName: record.projectName,
        serviceName: record.name,
        tag,
        digest,
        node: null,
        kept,
      });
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
