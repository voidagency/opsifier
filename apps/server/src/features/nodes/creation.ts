import {
  createBoxRequest,
  createComposeRequest,
  createDatabaseRequest,
  createMailboxRequest,
  createRegistryRequest,
  createServiceRequest,
  installTemplateRequest,
  MAIN_NODE,
  maySendMail,
  renameServiceRequest,
  serviceDefinitionRequest,
} from "@opsifier/contract";
import type { Context } from "hono";
import type { z } from "zod";
import type { AppDeps, AppEnv } from "../../core/context";
import { type AppError, badRequest, conflict, forbidden } from "../../core/errors";
import { requestAccess, requireProjectLevel } from "../access/guard";
import { type Access, canReachHost } from "../access/rules";
import { assertProgramMayChange } from "../pipeline/barrier";
import { findService, listServiceRecords } from "../services/repo";
import {
  assertAddressFree,
  assertNameFits,
  assertRoomForServices,
  requireProject,
  type ServiceTarget,
} from "../services/service";
import {
  findNodeService,
  isOnNode,
  leaveNameToNode,
  listNodeServices,
  releaseName,
  reserveName,
} from "./directory";
import { assertSameVersion, bringUpToDate, named, type Place, settle, succeeded } from "./exchange";
import { forwarded } from "./forward";
import { nodesOf } from "./manager";
import { assertTakesNew } from "./panel-server";
import type { NodeRow } from "./repo";
import { getNode, requireNode } from "./service";

/** One way to create services: what it is asked with, and the names that asks for. */
interface Creation {
  schema: z.ZodType;
  names(body: never): string[];
  /** The node it goes on when the request names none. This panel's own server without it, or when it says null. */
  placed?(deps: AppDeps, project: string): string | null;
}

const creation = <T extends z.ZodType>(
  schema: T,
  names: (body: z.output<T>) => string[],
  placed?: Creation["placed"],
): Creation => ({ schema, names, placed });

/**
 * Where a mailbox goes when nobody says. It holds what is sent from its own server and nothing else, so on
 * another one it would seem to hold the mail of the project while all of it leaves.
 */
function besideSenders(deps: AppDeps, project: string): string | null {
  if (listServiceRecords(deps.db, project).some(({ type }) => maySendMail(type))) {
    return null;
  }
  const senders = listNodeServices(deps.db, { project }).filter(({ summary }) => maySendMail(summary.type));
  const [only, ...others] = new Set(senders.map(({ nodeName }) => nodeName));
  if (only !== undefined && others.length > 0) {
    const nodes = [only, ...others].join(", ");
    throw badRequest(
      "mailbox_server_needed",
      `${project} runs on several servers (${nodes}), and a mailbox only holds the mail of its own. Name one in node, and make a mailbox on each.`,
      { node: "Choose a server" },
      { project, nodes },
    );
  }
  return only ?? null;
}

/** Under `projects/{project}/`, everything that brings new services into a project. */
const CREATIONS: Record<string, Creation> = {
  services: creation(createServiceRequest, ({ name }) => [name]),
  "services/definition": creation(serviceDefinitionRequest, ({ name }) => [name]),
  databases: creation(createDatabaseRequest, ({ name }) => [name]),
  box: creation(createBoxRequest, ({ name, database }) =>
    database === null ? [name] : [name, database.name],
  ),
  compose: creation(createComposeRequest, ({ name }) => [name]),
  registries: creation(createRegistryRequest, ({ name }) => [name]),
  mailboxes: creation(createMailboxRequest, ({ name }) => [name], besideSenders),
  // One that uses a database that is there already creates no other in its place.
  templates: creation(installTemplateRequest, ({ services }) =>
    Object.values(services).flatMap(({ name, existing }) => (existing === null ? [name] : [])),
  ),
};

/**
 * An administrator brings a project to any node. Someone who runs it stays with those it is on already:
 * bringing it to another server gives that server its variables and its people.
 */
export function assertMayBring(deps: AppDeps, access: Access, project: string, node: NodeRow): void {
  if (!canReachHost(access) && !isOnNode(deps.db, project, node.id)) {
    throw forbidden(
      "node_not_allowed",
      `Only an administrator can bring this project to ${node.name}, where it has no service yet.`,
    );
  }
}

const nameTaken = (name: string): AppError =>
  conflict("service_exists", `This project already has a service named ${name}.`, {
    name: "This name is taken in this project",
  });

const isTaken = (deps: AppDeps, project: string, name: string): boolean =>
  findService(deps.db, project, name) !== undefined || findNodeService(deps.db, project, name) !== undefined;

export function assertNamesFree(deps: AppDeps, project: string, names: readonly string[]): void {
  if (new Set(names).size < names.length) {
    throw conflict("service_exists", "Each of these services needs a name of its own.");
  }
  assertRoomForServices(deps, project, names.length);
  for (const name of names) {
    assertNameFits(project, name);
    if (isTaken(deps, project, name)) {
      throw nameTaken(name);
    }
    assertAddressFree(deps, { projectName: project, serviceName: name });
  }
}

/** What a template installed says of each of its services. */
export const nameInstalled: Place = (value, node) => {
  const { components } = value;
  if (Array.isArray(components)) {
    for (const component of components as Array<{ service?: Record<string, unknown> }>) {
      if (component.service !== undefined) {
        component.service.node = node;
      }
    }
  }
};

/**
 * Sends a node a request that gives its services these names. They are taken here first, so that no two
 * servers give the same one, and given back when the node refuses.
 */
async function sendHolding(
  deps: AppDeps,
  c: Context<AppEnv>,
  node: NodeRow,
  names: readonly ServiceTarget[],
  body: unknown,
  place?: Place,
): Promise<Response> {
  const remote = nodesOf(deps).reach(node);
  const giveBack = () => {
    for (const { projectName, serviceName } of names) {
      releaseName(deps.db, node.id, projectName, serviceName);
    }
    // The node may have been told of a project only for these.
    nodesOf(deps).changed();
  };
  deps.db.transaction((tx) => {
    for (const { projectName, serviceName } of names) {
      reserveName(tx, node.id, projectName, serviceName, new Date(deps.now()));
    }
  });
  try {
    await bringUpToDate(deps, node, remote);
  } catch (error) {
    giveBack();
    throw error;
  }
  const answer = await remote.send(forwarded(deps, c, { body })).catch((error: unknown) => {
    // It leaves open whether they are in use, which is for the node to say.
    for (const { projectName, serviceName } of names) {
      leaveNameToNode(deps.db, node.id, projectName, serviceName, new Date(deps.now()));
    }
    throw error;
  });
  // Refused or not, one may have been in use long enough to be listed: the node's list settles it.
  await settle(remote, answer, { whole: true });
  if (!succeeded(answer)) {
    giveBack();
    return named(c, answer, node.name);
  }
  return named(c, answer, node.name, place);
}

/**
 * Creates services on the node the request names. Null for a request this panel answers itself: one for
 * its own server, or one it can't read, which it explains better.
 */
export async function createOnNode(
  deps: AppDeps,
  c: Context<AppEnv>,
  project: string,
  what: string,
): Promise<Response | null> {
  const kind = Object.hasOwn(CREATIONS, what) ? CREATIONS[what] : undefined;
  if (kind === undefined || c.req.method !== "POST") {
    return null;
  }
  const body: unknown = await c.req.json().catch(() => undefined);
  const fields = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const chosen = "node" in fields ? fields.node : (kind.placed?.(deps, project) ?? MAIN_NODE);
  if (chosen === MAIN_NODE) {
    assertTakesNew(deps, null);
    return null;
  }
  const request = kind.schema.safeParse(body);
  if (!request.success) {
    return null;
  }
  const { node: _, ...rest } = fields;
  requireProject(deps, project);
  const access = requestAccess(deps, c);
  const node = requireNode(deps, getNode(deps, chosen as string, access).name);
  assertMayBring(deps, access, project, node);
  assertTakesNew(deps, node);
  assertSameVersion(deps, node);
  const names = kind.names(request.data as never);
  assertNamesFree(deps, project, names);
  return sendHolding(
    deps,
    c,
    node,
    names.map((serviceName) => ({ projectName: project, serviceName })),
    rest,
    what === "templates" ? nameInstalled : undefined,
  );
}

/**
 * Gives a service of a node another name or project, on the same node. Null for a request this panel
 * can't read, which it explains better itself.
 */
export async function renameOnNode(
  deps: AppDeps,
  c: Context<AppEnv>,
  node: NodeRow,
  from: ServiceTarget,
): Promise<Response | null> {
  const request = renameServiceRequest.safeParse(await c.req.json().catch(() => undefined));
  if (!request.success) {
    return null;
  }
  const body = request.data;
  const to = { projectName: body.projectName, serviceName: body.name };
  if (to.projectName === from.projectName && to.serviceName === from.serviceName) {
    // Nothing to hold for it, and the node says that nothing would change.
    return sendHolding(deps, c, node, [], body);
  }
  const access = requestAccess(deps, c);
  // The table checked the project in the path. A move also writes into the one in the body.
  requireProjectLevel(access, c.req.method, to.projectName, "operator");
  requireProject(deps, to.projectName);
  assertMayBring(deps, access, to.projectName, node);
  assertNameFits(to.projectName, to.serviceName);
  if (to.projectName !== from.projectName) {
    assertProgramMayChange(deps, { projectName: to.projectName, serviceName: null });
    assertRoomForServices(deps, to.projectName);
  }
  if (isTaken(deps, to.projectName, to.serviceName)) {
    throw nameTaken(to.serviceName);
  }
  assertAddressFree(deps, to, { moving: from });
  return sendHolding(deps, c, node, [to], body);
}
