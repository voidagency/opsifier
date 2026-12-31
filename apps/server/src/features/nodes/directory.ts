import { MAX_SERVICES_PER_PROJECT, type ServiceSummary, type StrayService } from "@opsifier/contract";
import { and, eq, inArray, isNotNull, isNull, ne } from "drizzle-orm";
import type { Db, DbHandle } from "../../core/db";
import { actions, nodeProjects, nodeServices, nodes, projects, services } from "../../core/db/schema";
import { type AppError, conflict } from "../../core/errors";
import type { LinkService } from "../../core/link/protocol";
import { movingOn, projectsMovingOn } from "../project-move/repo";
import { findService } from "../services/repo";
import { getSetting } from "../system/repo";

/**
 * Which node holds which service, on the panel that manages them. A service of this server is never in
 * here, and a name is in one place only: within a project, a name says which server to ask.
 */
export type NodeServiceRow = typeof nodeServices.$inferSelect;

const at = (project: string, name: string) =>
  and(eq(nodeServices.projectName, project), eq(nodeServices.name, name));

export function findNodeService(db: DbHandle, project: string, name: string): NodeServiceRow | undefined {
  return db.select().from(nodeServices).where(at(project, name)).get();
}

/** The services of nodes there are to show: not the ones whose creation is still under way. */
export function listNodeServices(
  db: DbHandle,
  filter: { project?: string; nodeId?: string } = {},
): Array<NodeServiceRow & { summary: ServiceSummary; nodeName: string }> {
  return db
    .select({ service: nodeServices, nodeName: nodes.name })
    .from(nodeServices)
    .innerJoin(nodes, eq(nodeServices.nodeId, nodes.id))
    .where(
      and(
        isNotNull(nodeServices.summary),
        filter.project === undefined ? undefined : eq(nodeServices.projectName, filter.project),
        filter.nodeId === undefined ? undefined : eq(nodeServices.nodeId, filter.nodeId),
      ),
    )
    .orderBy(nodeServices.projectName, nodeServices.name)
    .all()
    .flatMap(({ service, nodeName }) =>
      service.summary === null ? [] : [{ ...service, summary: service.summary, nodeName }],
    );
}

/** Every name taken on a node in this project, creations under way included. */
export function namesOnNodes(db: DbHandle, project: string, exceptNode?: string): string[] {
  return db
    .select({ name: nodeServices.name, nodeId: nodeServices.nodeId })
    .from(nodeServices)
    .where(eq(nodeServices.projectName, project))
    .all()
    .filter((row) => row.nodeId !== exceptNode)
    .map((row) => row.name);
}

/** Whether a project has a service on this node, one being created included. */
export const isOnNode = (db: DbHandle, project: string, nodeId: string): boolean =>
  db
    .select({ name: nodeServices.name })
    .from(nodeServices)
    .where(and(eq(nodeServices.projectName, project), eq(nodeServices.nodeId, nodeId)))
    .limit(1)
    .get() !== undefined;

/** On a node: where its panel's last state left the names each project uses on its other servers. */
export const TAKEN_SETTING = "link_taken_names";
export type Taken = Record<string, string[]>;

/**
 * Names this project uses on the servers other than this one. A panel knows them from its directory and
 * a node was told them, so whichever of the two asks, one of these is empty.
 */
export function namesElsewhere(db: DbHandle, project: string): string[] {
  const told = (getSetting(db, TAKEN_SETTING) as Taken | undefined)?.[project] ?? [];
  return [...namesOnNodes(db, project), ...told];
}

/**
 * What to say of a service this server does not run but another one of the same project does. Null when
 * the project has no such service anywhere.
 */
export function runsElsewhere(db: DbHandle, project: string, name: string): AppError | null {
  const row = findNodeService(db, project, name);
  if (row !== undefined) {
    const node = db.select({ name: nodes.name }).from(nodes).where(eq(nodes.id, row.nodeId)).get()?.name;
    // While it is being created there is nothing to speak of yet.
    if (row.serviceId === null || node === undefined) {
      return null;
    }
    return conflict(
      "service_on_node",
      `${name} runs on ${node}, and this only works with services of the panel's own server.`,
      undefined,
      { service: name, node },
    );
  }
  return namesElsewhere(db, project).includes(name)
    ? conflict(
        "service_on_other_server",
        `${name} runs on another server, and this only works between services of the same one.`,
        undefined,
        { service: name },
      )
    : null;
}

/** Whether a service of this project, on any node, has the run of the server it is on. */
export function reachesNodeOf(db: DbHandle, project: string): boolean {
  return (
    db
      .select({ name: nodeServices.name })
      .from(nodeServices)
      .where(and(eq(nodeServices.projectName, project), eq(nodeServices.reachesServer, true)))
      .limit(1)
      .get() !== undefined
  );
}

/** The projects a node has to know: those with a service there, or one on its way there or from there. */
export function projectsOnNode(db: Db, nodeId: string): string[] {
  const held = db
    .selectDistinct({ name: nodeServices.projectName })
    .from(nodeServices)
    .where(eq(nodeServices.nodeId, nodeId))
    .all()
    .map((row) => row.name);
  return [...new Set([...held, ...projectsMovingOn(db, nodeId)])].sort();
}

export function findByDeployToken(db: DbHandle, hash: string): NodeServiceRow | undefined {
  return db.select().from(nodeServices).where(eq(nodeServices.deployTokenHash, hash)).get();
}

export function findByWebhook(db: DbHandle, id: string): NodeServiceRow | undefined {
  return db.select().from(nodeServices).where(eq(nodeServices.webhookId, id)).get();
}

const brought = (project: string, nodeId: string) =>
  and(eq(nodeProjects.projectName, project), eq(nodeProjects.nodeId, nodeId));

/**
 * Lets a project onto a node, which is told its variables and its people as soon as it has a service there.
 * The caller has checked that whoever asks may decide that. Nothing a node says ever does.
 */
export function bringProject(db: DbHandle, nodeId: string, project: string, now: Date): void {
  db.insert(nodeProjects)
    .values({ nodeId, projectName: project, createdAt: now })
    .onConflictDoUpdate({ target: [nodeProjects.nodeId, nodeProjects.projectName], set: { open: true } })
    .run();
}

/** Whether somebody ever brought this project to this node, even if nothing of it is left there. */
export const wasBrought = (db: DbHandle, project: string, nodeId: string): boolean =>
  db.select({ open: nodeProjects.open }).from(nodeProjects).where(brought(project, nodeId)).get() !==
  undefined;

/** Takes a name for a service about to be created on a node. The caller has checked it is free. */
export function reserveName(db: DbHandle, nodeId: string, project: string, name: string, now: Date): void {
  bringProject(db, nodeId, project, now);
  db.insert(nodeServices)
    .values({ projectName: project, name, nodeId, reservedAt: now, updatedAt: now })
    .run();
}

/** Gives a name back after a creation that failed. One that made it to the node stays. */
export function releaseName(db: DbHandle, nodeId: string, project: string, name: string): void {
  db.delete(nodeServices)
    .where(and(at(project, name), eq(nodeServices.nodeId, nodeId), isNull(nodeServices.serviceId)))
    .run();
}

/** How long a node may still be at what it was asked, when no answer came of it. A rename stops the service first. */
const DOUBT_MS = 10 * 60_000;

/**
 * Leaves it to a node whether a service it was to create is there, when no answer came of it. The name stays
 * taken while the node may still be making it, and then until a list of the node goes without it.
 */
export function leaveNameToNode(
  db: DbHandle,
  nodeId: string,
  project: string,
  name: string,
  now: Date,
): void {
  db.update(nodeServices)
    .set({ reservedAt: null, updatedAt: now })
    .where(and(at(project, name), eq(nodeServices.nodeId, nodeId), isNull(nodeServices.serviceId)))
    .run();
}

/** Whether a name is held for a service that is being created, or may be: no list has to have it yet. */
const isAwaited = ({ serviceId, reservedAt, updatedAt }: NodeServiceRow, now: Date): boolean =>
  serviceId === null && (reservedAt !== null || now.getTime() - updatedAt.getTime() < DOUBT_MS);

/**
 * Gives back the names held for creations nobody waits for any more, on one node or on all of them: the
 * link went while they were under way, or this panel stopped. What was created all the same comes back
 * with the node's next list.
 */
export function dropReservations(db: DbHandle, nodeId?: string): void {
  db.delete(nodeServices)
    .where(
      and(isNull(nodeServices.serviceId), nodeId === undefined ? undefined : eq(nodeServices.nodeId, nodeId)),
    )
    .run();
}

const keyOf = (row: { projectName: string; name: string }): string => `${row.projectName}/${row.name}`;

/** Whether the service of that name is on this panel's own server, or on another node than this one. */
function isElsewhere(db: DbHandle, nodeId: string, project: string, name: string): boolean {
  const holder = findNodeService(db, project, name);
  if (holder?.nodeId === nodeId && movingOn(db, nodeId).held.has(`${project}/${name}`)) {
    return false;
  }
  return findService(db, project, name) !== undefined || (holder !== undefined && holder.nodeId !== nodeId);
}

/** What something is about, as an Action says it. */
export interface Subject {
  projectName: string | null;
  serviceName: string | null;
}

/**
 * What something a node did is about, for this panel. It is filed under a project somebody brought there,
 * and under a service no other server has. Under any other name it would sit among the activity of people
 * who have no part in that server, so it is told without one, which leaves it to administrators.
 */
export function subjectOf(db: DbHandle, nodeId: string, { projectName, serviceName }: Subject): Subject {
  if (projectName === null || !wasBrought(db, projectName, nodeId)) {
    return { projectName: null, serviceName: null };
  }
  const known = serviceName !== null && !isElsewhere(db, nodeId, projectName, serviceName);
  return { projectName, serviceName: known ? serviceName : null };
}

/** What came of reading the services of a node. */
export interface Recorded {
  /** Left out: nobody brought their project there, another server has them, or their project is full. */
  strays: StrayService[];
  /** Whether it holds other services than before, or the same ones under other names. */
  changed: boolean;
  /** Whether what they answer on changed. */
  routed: boolean;
}

/** What the directory keeps of a service besides its place. */
export const factsOf = (service: LinkService) => ({
  serviceId: service.id,
  summary: service.summary,
  deployTokenHash: service.deployTokenHash,
  webhookId: service.webhookId,
  reachesServer: service.reachesServer,
  routes: service.routes,
  endpoint: service.endpoint,
});

function says(row: NodeServiceRow, facts: ReturnType<typeof factsOf>): boolean {
  const { serviceId, summary, deployTokenHash, webhookId, reachesServer, routes, endpoint } = row;
  const known = { serviceId, summary, deployTokenHash, webhookId, reachesServer, routes, endpoint };
  return JSON.stringify(known) === JSON.stringify(facts);
}

/** What decides which addresses lead to a node, and to which of its services. */
const addressesOf = (
  rows: ReadonlyArray<Pick<NodeServiceRow, "projectName" | "name" | "serviceId" | "routes">>,
) =>
  JSON.stringify(
    rows
      .filter(({ routes }) => routes.length > 0)
      .map(
        ({ projectName, name, serviceId, routes }) => [`${projectName}/${name}`, serviceId, routes] as const,
      )
      .sort(([a], [b]) => a.localeCompare(b)),
  );

/**
 * Brings the directory in line with what a node says it holds: renamed services move, new ones come in
 * and those it no longer has go. A node takes no name from another server by saying it has it, nor a
 * service by its id, and gets no project that way: it is only believed about those somebody brought to it.
 */
export function recordServices(db: Db, nodeId: string, found: readonly LinkService[], now: Date): Recorded {
  return db.transaction((tx) => {
    const node = tx.select({ name: nodes.name }).from(nodes).where(eq(nodes.id, nodeId)).get()?.name;
    if (node === undefined) {
      return { strays: [], changed: false, routed: false };
    }
    const exists = new Set(
      tx
        .select({ name: projects.name })
        .from(projects)
        .all()
        .map(({ name }) => name),
    );
    const open = new Set(
      tx
        .select({ name: nodeProjects.projectName })
        .from(nodeProjects)
        .where(and(eq(nodeProjects.nodeId, nodeId), eq(nodeProjects.open, true)))
        .all()
        .map(({ name }) => name),
    );
    const elsewhere = [
      ...tx
        .select({ projectName: services.projectName, name: services.name, id: services.id })
        .from(services)
        .all(),
      ...tx
        .select({
          projectName: nodeServices.projectName,
          name: nodeServices.name,
          id: nodeServices.serviceId,
        })
        .from(nodeServices)
        .where(ne(nodeServices.nodeId, nodeId))
        .all(),
    ];
    const names = new Set(elsewhere.map(keyOf));
    const ids = new Set(elsewhere.map(({ id }) => id));
    // All that a project has so far, wherever it is, each name once: what moves is on two servers.
    const inProject = new Map<string, Set<string>>();
    const namesIn = (project: string): Set<string> => {
      const found = inProject.get(project) ?? new Set();
      inProject.set(project, found);
      return found;
    };
    for (const { projectName, name } of elsewhere) {
      namesIn(projectName).add(name);
    }
    const known = tx.select().from(nodeServices).where(eq(nodeServices.nodeId, nodeId)).all();
    const moving = movingOn(tx, nodeId);

    const whyNot = ({ id, summary }: LinkService): StrayService["reason"] | null => {
      const key = keyOf(summary);
      if (!exists.has(summary.projectName)) {
        return "no_project";
      }
      if (!open.has(summary.projectName)) {
        return "not_brought";
      }
      if (moving.held.get(key) === id) {
        return null;
      }
      if (names.has(key)) {
        return "name_taken";
      }
      if (ids.has(id)) {
        return "same_service";
      }
      const all = namesIn(summary.projectName);
      return all.size >= MAX_SERVICES_PER_PROJECT && !all.has(summary.name) ? "project_full" : null;
    };

    const strays: StrayService[] = [];
    const kept = new Map<string, LinkService>();
    for (const service of found) {
      const { projectName, name } = service.summary;
      const key = keyOf(service.summary);
      if (moving.passing.has(key)) {
        // Half here, on its way in or out: the other server has it, and that is no surprise.
        continue;
      }
      const reason = whyNot(service);
      if (reason === null) {
        kept.set(key, service);
        ids.add(service.id);
        namesIn(projectName).add(name);
      } else {
        strays.push({ projectName, name, reason });
      }
    }

    const byId = new Map([...kept.values()].map((service) => [service.id, service]));
    const before = new Map(known.map((row) => [keyOf(row), row]));
    for (const row of known) {
      const same = row.serviceId === null ? undefined : byId.get(row.serviceId);
      const stays = same !== undefined && keyOf(same.summary) === keyOf(row);
      if (isAwaited(row, now) || stays) {
        continue;
      }
      tx.delete(nodeServices).where(at(row.projectName, row.name)).run();
      if (same !== undefined) {
        // Its history follows it here as it did there.
        tx.update(actions)
          .set({ projectName: same.summary.projectName, serviceName: same.summary.name })
          .where(
            and(
              eq(actions.node, node),
              eq(actions.projectName, row.projectName),
              eq(actions.serviceName, row.name),
            ),
          )
          .run();
      }
    }
    for (const [key, service] of kept) {
      const { projectName, name } = service.summary;
      const row = before.get(key);
      const facts = factsOf(service);
      if (row !== undefined && says(row, facts)) {
        continue;
      }
      const values = { nodeId, ...facts, reservedAt: null, updatedAt: now };
      tx.insert(nodeServices)
        .values({ projectName, name, ...values })
        .onConflictDoUpdate({ target: [nodeServices.projectName, nodeServices.name], set: values })
        .run();
    }

    // Nothing of these is there any more, and nothing is on its way.
    const present = new Set([
      ...found.map(({ summary }) => summary.projectName),
      ...known.filter((row) => isAwaited(row, now)).map(({ projectName }) => projectName),
      ...projectsMovingOn(tx, nodeId),
    ]);
    const left = [...open].filter((project) => !present.has(project));
    if (left.length > 0) {
      tx.update(nodeProjects)
        .set({ open: false })
        .where(and(eq(nodeProjects.nodeId, nodeId), inArray(nodeProjects.projectName, left)))
        .run();
    }

    const held = known.filter(({ serviceId }) => serviceId !== null).map(keyOf);
    const nowThere = [...kept.values()].map(({ id, summary, routes }) => ({
      projectName: summary.projectName,
      name: summary.name,
      serviceId: id,
      routes,
    }));
    return {
      strays,
      changed:
        kept.size !== held.length || known.some((row) => !isAwaited(row, now) && !kept.has(keyOf(row))),
      routed: addressesOf(known) !== addressesOf(nowThere),
    };
  });
}
