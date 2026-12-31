import {
  type CreateRegistryCopyRequest,
  MAIN_NODE,
  MAX_REGISTRY_COPIES,
  type RegistryCopies,
  type RegistryCopy,
  type RegistryCopyObstacle,
  type RegistryCopyProgress,
  type RegistryCopyState,
} from "@opsifier/contract";
import type { AppDeps } from "../../../core/context";
import { AppError, conflict, notFound } from "../../../core/errors";
import { type Access, canReachHost, canSeeProject } from "../../access/rules";
import { assertMayBring, assertNamesFree } from "../../nodes/creation";
import {
  findNodeService,
  isOnNode,
  leaveNameToNode,
  listNodeServices,
  releaseName,
  reserveName,
} from "../../nodes/directory";
import { assertSameVersion, bringUpToDate } from "../../nodes/exchange";
import { nodesOf } from "../../nodes/manager";
import { assertTakesNew, ownServerName } from "../../nodes/panel-server";
import { unreachable } from "../../nodes/remote";
import { findNode, type NodeRow } from "../../nodes/repo";
import { getNode, requireNode } from "../../nodes/service";
import { findService } from "../../services/repo";
import { requireProject, type ServiceTarget } from "../../services/service";
import { registrySwitching, requireRegistry } from "../record";
import { createRegistry } from "../service";
import { keeperOf, mainAddress, waysTo } from "./keeper";
import { changePairs } from "./pairs";
import { type Around, askOf, callOn, lookAround, type Placed, type ServerId } from "./servers";
import { openSwitchOf } from "./switches";
import { NOTHING_KNOWN } from "./wire";

export const stateOf = (
  { problem, comparedAt, currentAt, missing }: RegistryCopyProgress,
  isBehind = false,
): RegistryCopyState => {
  if (problem !== null) {
    return "late";
  }
  if (comparedAt === null || missing === null) {
    return "waiting";
  }
  // It is compared once more after the last version has come, and only then has it all.
  return missing.versions > 0 || currentAt === null || isBehind ? "copying" : "current";
};

const nodeName = (deps: Pick<AppDeps, "db">, server: ServerId): string | null =>
  server === null ? null : (findNode(deps.db, server)?.name ?? null);

/** Which registry a request is about, whichever server it is on. */
export function identify(deps: AppDeps, target: ServiceTarget): { id: string; server: ServerId } {
  const { projectName, serviceName } = target;
  if (findService(deps.db, projectName, serviceName) !== undefined) {
    const { id } = requireRegistry(deps, target);
    if (id !== null) {
      return { id, server: null };
    }
  }
  const row = findNodeService(deps.db, projectName, serviceName);
  if (row === undefined || row.serviceId === null || row.summary?.type !== "registry") {
    throw notFound("This service is not a registry.");
  }
  return { id: row.serviceId, server: row.nodeId };
}

/** The same, with what its server says of it now. */
export function placedAt(deps: AppDeps, around: Around, target: ServiceTarget): Placed {
  const { id, server } = identify(deps, target);
  const found = around.find(id);
  if (found !== undefined) {
    return found;
  }
  const node = server === null ? undefined : findNode(deps.db, server);
  if (node !== undefined && around.surveyOf(server) === "outdated") {
    assertSameVersion(deps, node);
  }
  if (node !== undefined && around.surveyOf(server) === "silent") {
    throw unreachable(node.name);
  }
  throw conflict(
    "registry_on_its_way",
    "This registry is on its way to another server. Look again once it has arrived.",
  );
}

function toCopy(deps: AppDeps, copy: Placed, original: { server: ServerId } | undefined): RegistryCopy {
  const progress = copy.copyOf?.progress ?? NOTHING_KNOWN;
  return {
    project: copy.project,
    service: copy.service,
    node: nodeName(deps, copy.server),
    state: stateOf(progress, copy.copyOf?.isBehind),
    sameServer: original !== undefined && original.server === copy.server,
    ...progress,
  };
}

/** A copy whose server says nothing: of that one, only its place is known. */
function silentCopies(deps: AppDeps, around: Around, original: Placed): RegistryCopy[] {
  const known = listNodeServices(deps.db);
  return original.copies.flatMap(({ id }): RegistryCopy[] => {
    const row = around.find(id) === undefined ? known.find(({ serviceId }) => serviceId === id) : undefined;
    if (row === undefined) {
      return [];
    }
    const problem = around.surveyOf(row.nodeId) === "outdated" ? "outdated" : "silent";
    return [
      {
        project: row.projectName,
        service: row.name,
        node: row.nodeName,
        state: "late",
        sameServer: original.server === row.nodeId,
        ...NOTHING_KNOWN,
        problem,
      },
    ];
  });
}

const isClosed = (deps: AppDeps, node: NodeRow | null): boolean => {
  try {
    assertTakesNew(deps, node);
    return false;
  } catch {
    return true;
  }
};

/** The servers somebody could make a copy on, and what is in the way there. */
function placesFor(
  deps: AppDeps,
  access: Access,
  around: Around,
  original: Placed,
): RegistryCopies["places"] {
  return around.servers.flatMap(({ server, survey }) => {
    const node = server === null ? null : findNode(deps.db, server);
    if (node === undefined) {
      return [];
    }
    if (node !== null && !canReachHost(access) && !isOnNode(deps.db, original.project, node.id)) {
      return [];
    }
    const obstacle: RegistryCopyObstacle | null = isClosed(deps, node)
      ? "closed"
      : typeof survey === "string"
        ? survey
        : node !== null && node.version !== null && node.version !== deps.config.version
          ? "outdated"
          : waysTo(original, { server }).length === 0
            ? "no-address"
            : null;
    return [
      {
        node: node?.name ?? MAIN_NODE,
        label: node === null ? ownServerName(deps) : null,
        sameServer: original.server === server,
        freeBytes: typeof survey === "string" ? null : survey.freeBytes,
        obstacle,
      },
    ];
  });
}

/** The registry a copy is of, when no server says that it has it. */
function lostOriginal(
  deps: AppDeps,
  around: Around,
  id: string,
  { copyOf }: Placed,
): RegistryCopies["original"] {
  const row = listNodeServices(deps.db).find(({ serviceId }) => serviceId === id);
  return {
    project: row?.projectName ?? copyOf?.project ?? "",
    service: row?.name ?? copyOf?.service ?? "",
    node: row?.nodeName ?? null,
    state: around.isWhole ? "gone" : "silent",
    address: null,
    https: false,
    versions: null,
    bytes: null,
  };
}

/** A registry and its copies, asked of any of them. */
export async function describeCopies(
  deps: AppDeps,
  access: Access,
  target: ServiceTarget,
): Promise<RegistryCopies> {
  const around = await lookAround(deps, { rooms: true });
  const asked = placedAt(deps, around, target);
  const originalId = around.originalOf(asked.id) ?? asked.copyOf?.id ?? asked.id;
  const original = around.find(originalId);
  const placed = around.copiesOf(originalId);
  const isKnown = asked.id === originalId || placed.includes(asked);
  const isGone = original === undefined && around.isWhole;
  const all = [
    // Each finds out at its next look, minutes later. This panel already knows.
    ...placed.map((copy) => ({
      ...toCopy(deps, copy, original),
      ...(isGone ? { state: "late" as const, problem: "original-gone" as const } : {}),
    })),
    ...(original === undefined ? [] : silentCopies(deps, around, original)),
    // It says that it is one, and this panel knows nothing of it, as after it was put back from a backup.
    ...(isKnown
      ? []
      : [{ ...toCopy(deps, asked, original), state: "late" as const, problem: "refused" as const }]),
  ].sort((one, other) => one.service.localeCompare(other.service, "en"));
  const copies = all.filter(({ project }) => canSeeProject(access, project));
  const main = original === undefined ? null : mainAddress(original.addresses);
  return {
    role: asked.id === originalId ? "original" : "copy",
    original:
      original === undefined
        ? lostOriginal(deps, around, originalId, asked)
        : {
            project: original.project,
            service: original.service,
            node: nodeName(deps, original.server),
            state: original.answering ? "answering" : "silent",
            address: main?.host ?? null,
            https: main?.https ?? false,
            versions: keeperOf(deps).versionsOf(original.id),
            bytes: original.usedBytes,
          },
    copies,
    hidden: all.length - copies.length,
    places: original === undefined ? [] : placesFor(deps, access, around, original),
    switching:
      openSwitchOf(deps.db, originalId)?.actionId ?? openSwitchOf(deps.db, asked.id)?.actionId ?? null,
  };
}

/** Has a node make a copy. Its name is taken here first, so that no two servers give the same one. */
async function createOnNode(
  deps: AppDeps,
  node: NodeRow,
  { projectName, serviceName }: ServiceTarget,
  original: Placed,
  actorEmail: string | undefined,
): Promise<string> {
  const remote = nodesOf(deps).reach(node);
  const giveBack = (): void => {
    releaseName(deps.db, node.id, projectName, serviceName);
    nodesOf(deps).changed();
  };
  deps.db.transaction((tx) => reserveName(tx, node.id, projectName, serviceName, new Date(deps.now())));
  try {
    await bringUpToDate(deps, node, remote);
  } catch (error) {
    giveBack();
    throw error;
  }
  try {
    const { id, project, service } = original;
    const made = await askOf(deps, node.id, "create", {
      project: projectName,
      service: serviceName,
      original: { id, project, service },
      actorEmail: actorEmail ?? null,
    });
    await remote.refresh().catch(() => {});
    return made.id;
  } catch (error) {
    if (error instanceof AppError && error.code === "node_unreachable") {
      // It may be there all the same, which is for the node to say.
      leaveNameToNode(deps.db, node.id, projectName, serviceName, new Date(deps.now()));
    } else {
      giveBack();
    }
    throw error;
  }
}

/** Makes a registry that copies another, on whichever server is asked for. It starts at once. */
export async function createCopy(
  deps: AppDeps,
  access: Access,
  target: ServiceTarget,
  { name, node: chosen }: CreateRegistryCopyRequest,
  actorEmail: string | undefined,
): Promise<void> {
  const { projectName } = target;
  requireProject(deps, projectName);
  const node =
    chosen === undefined || chosen === MAIN_NODE
      ? null
      : requireNode(deps, getNode(deps, chosen, access).name);
  const around = await lookAround(deps);
  const original = placedAt(deps, around, target);
  if (original.copyOf !== null) {
    const { project, service } = original.copyOf;
    throw conflict(
      "registry_is_copy",
      `${projectName}/${original.service} is a copy itself. Make another one of ${project}/${service}.`,
    );
  }
  if (openSwitchOf(deps.db, original.id) !== undefined) {
    throw registrySwitching(original.project, original.service);
  }
  // One on a server that says nothing counts as well.
  const away = around.isWhole ? [] : original.copies.filter(({ id }) => around.find(id) === undefined);
  if (around.copiesOf(original.id).length + away.length >= MAX_REGISTRY_COPIES) {
    throw conflict(
      "registry_copies_full",
      `A registry can have ${MAX_REGISTRY_COPIES} copies at most. Delete one first.`,
    );
  }
  const home = original.server === null ? undefined : findNode(deps.db, original.server);
  if (home !== undefined) {
    assertSameVersion(deps, home);
  }
  if (node !== null) {
    assertMayBring(deps, access, projectName, node);
    assertSameVersion(deps, node);
  }
  assertTakesNew(deps, node);
  assertNamesFree(deps, projectName, [name]);
  if (waysTo(original, { server: node?.id ?? null }).length === 0) {
    throw conflict(
      "registry_no_address",
      `A copy reads ${projectName}/${original.service} on its address, and it has none on HTTPS. Give it one first.`,
    );
  }
  const made = { projectName, serviceName: name };
  let id: string | null;
  if (node === null) {
    await createRegistry(deps, projectName, { name }, actorEmail, {
      id: original.id,
      projectName: original.project,
      serviceName: original.service,
    });
    ({ id } = requireRegistry(deps, made));
  } else {
    id = await createOnNode(deps, node, made, original, actorEmail);
  }
  if (id !== null) {
    const copy = id;
    changePairs(deps.db, new Date(deps.now()), (pairs) => pairs.set(copy, original.id));
  }
  keeperOf(deps).runSoon();
}

/** The copy a request is about. */
export function copyAt(deps: AppDeps, around: Around, target: ServiceTarget): Placed {
  const copy = placedAt(deps, around, target);
  if (copy.copyOf === null) {
    throw conflict("registry_not_copy", `${copy.project}/${copy.service} is not a copy of another registry.`);
  }
  return copy;
}

/** Compares a copy with its original now, and waits a little for what comes of it. */
export async function checkCopy(deps: AppDeps, target: ServiceTarget): Promise<void> {
  const { id, server } = identify(deps, target);
  await keeperOf(deps).run();
  await callOn(deps, server, "soon", { id }).catch(() => {});
}

export async function agreeToRemovals(
  deps: AppDeps,
  target: ServiceTarget,
  versions: number,
  actorEmail: string | undefined,
): Promise<void> {
  const copy = copyAt(deps, await lookAround(deps, { known: true }), target);
  const { agreed } = await askOf(deps, copy.server, "agree", { id: copy.id, versions });
  if (!agreed) {
    throw conflict(
      "registry_copy_changed",
      "Something has changed since this was shown. Look again at what is to leave, and agree to that.",
    );
  }
  deps.actions.record({
    type: "registry.copy-agree",
    title: `Let ${versions} ${versions === 1 ? "version" : "versions"} leave ${copy.project}/${copy.service}, which its original no longer has`,
    projectName: copy.project,
    serviceName: copy.service,
    actorEmail,
  });
}
