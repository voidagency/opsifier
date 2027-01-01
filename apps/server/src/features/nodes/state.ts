import { rmdir } from "node:fs/promises";
import { join } from "node:path";
import { isProtectedPurpose, parseEnvText } from "@opsifier/contract";
import { asc, eq, inArray, or, sql } from "drizzle-orm";
import type { AppDeps } from "../../core/context";
import type { DbHandle } from "../../core/db";
import { gitKnownHosts, projectMembers, projects, services, settings, users } from "../../core/db/schema";
import type { LinkState } from "../../core/link/protocol";
import { receiveGithubToken } from "../github/service";
import { keepEnvironments, PIPELINE_SETTING, pipelineFor } from "../pipeline/known";
import { privateNetworkOf } from "../private-network/network";
import { networkOf } from "../private-network/plan";
import { holdNetwork, NETWORK_SETTING } from "../private-network/repo";
import { EPHEMERAL_SETTING } from "../project-expiry/capacity";
import { CLOSED_SETTING, closedHere, HELD_SETTING } from "../project-move/hold";
import { closedOn, heldOn, movingOn } from "../project-move/repo";
import {
  ensureProjectNetwork,
  ensureProxyNetwork,
  joinProxyToNetworks,
  removeProjectNetwork,
} from "../projects/network";
import { deleteProject, findProject } from "../projects/repo";
import { keepElsewhere, REGISTRIES_SETTING, registriesFor } from "../registry/projects/known";
import { getLetsEncryptEmail, LETS_ENCRYPT_EMAIL_KEY } from "../server/settings";
import { readProtection } from "../server-purpose/repo";
import { gateFor } from "../server-purpose/shared";
import { revokeTriggersOfAccount } from "../service-tabs/deployments/trigger";
import { openEnv, sealEnv, sealRetired, valuesGone } from "../services/env-store";
import { countServices, findService } from "../services/repo";
import { writeProxyConfig } from "../services/service";
import { relayIdentity } from "../site-relay/identity";
import { applyRelay } from "../site-relay/node";
import { RELAY_SETTING } from "../site-relay/node-routes";
import { relayedHosts } from "../site-relay/repo";
import { receiveProviders } from "../storage-providers/service";
import { getSetting, putSetting } from "../system/repo";
import { credentialsFor, handBackCredentials } from "./credentials";
import { namesOnNodes, projectsOnNode, TAKEN_SETTING, type Taken } from "./directory";

/** A password nobody has: accounts sign in on their panel, and a node only knows what they may do. */
const NO_PASSWORD = "!";
const STATE_SETTING = "link_state";
/** The version of Opsifier that took it in, which may have known of less than this one. */
const STATE_VERSION_SETTING = "link_state_version";

/** Names of a project's services that run on this server, for the other servers to leave alone. */
const namesHere = (db: DbHandle, project: string): string[] =>
  db
    .select({ name: services.name })
    .from(services)
    .where(eq(services.projectName, project))
    .all()
    .map((row) => row.name);

/**
 * Everything one node has to know of what is decided on this panel: who may do what in the projects it
 * holds a part of, the settings its services use and the credentials it was given. Written whole each
 * time, so that a node that was away for a week needs nothing else to catch up. What the server is for
 * is not in it: its sites stay closed until an administrator says so of that server, whatever this one
 * is for.
 */
export function buildState(deps: AppDeps, nodeId: string): LinkState {
  const { db } = deps;
  const names = projectsOnNode(db, nodeId);
  const moving = movingOn(db, nodeId);
  const gate = gateFor(db, nodeId, deps.now());
  const rows =
    names.length === 0 ? [] : db.select().from(projects).where(inArray(projects.name, names)).all();
  const members =
    names.length === 0
      ? []
      : db.select().from(projectMembers).where(inArray(projectMembers.projectName, names)).all();
  const accounts = db
    .select()
    .from(users)
    .where(
      or(
        eq(users.role, "admin"),
        sql`${users.allProjectsRole} IS NOT NULL`,
        inArray(
          users.id,
          members.map((row) => row.userId),
        ),
      ),
    )
    .orderBy(asc(users.id))
    .all();

  const state: Omit<LinkState, "id"> = {
    users: accounts.map((user) => ({
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      isOwner: user.isOwner,
      hostAdmin: user.hostAdmin,
      allProjectsRole: user.allProjectsRole,
      deactivatedAt: user.deactivatedAt?.getTime() ?? null,
      issuedRevokedAt: user.issuedRevokedAt?.getTime() ?? null,
      createdAt: user.createdAt.getTime(),
    })),
    projects: rows
      .map((project) => ({
        name: project.name,
        createdAt: project.createdAt.getTime(),
        env: openEnv(deps, project.sealedEnv),
        members: members
          .filter((member) => member.projectName === project.name)
          .map((member) => ({ user: member.userId, role: member.role }))
          .sort((a, b) => a.user.localeCompare(b.user)),
        // One that has just come from another server may still have something under its name there.
        taken: [...new Set([...namesHere(db, project.name), ...namesOnNodes(db, project.name, nodeId)])]
          .filter((name) => !moving.held.has(`${project.name}/${name}`))
          .sort(),
        ...(project.closedNetwork ? { closedNetwork: true } : {}),
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    ...credentialsFor(deps, nodeId),
    knownHosts: db
      .select()
      .from(gitKnownHosts)
      .orderBy(asc(gitKnownHosts.id))
      .all()
      .map((row) => ({ ...row, createdAt: row.createdAt.getTime() })),
    letsEncryptEmail: getLetsEncryptEmail(deps),
    relay: {
      certificate: relayIdentity(deps).certificate,
      gated: isProtectedPurpose(readProtection(db).purpose),
      hosts: relayedHosts(db, nodeId),
      ...(gate === null ? {} : { gate }),
    },
    held: heldOn(db, nodeId),
    closed: closedOn(db, nodeId),
    ephemeral: rows
      .filter((project) => project.expiresAt !== null)
      .map((project) => project.name)
      .sort(),
    network: networkOf(deps, nodeId),
    registries: registriesFor(deps, nodeId, rows),
    pipeline: pipelineFor(db, names),
  };
  // Keyed, so that a node learns nothing from it but whether two states are the same.
  return { id: deps.secrets.fingerprint(JSON.stringify(state), "node-state"), ...state };
}

/** On a node: the state it holds, by the name its panel gave it. */
export function heldState(db: DbHandle): string | null {
  const id = getSetting(db, STATE_SETTING);
  return typeof id === "string" ? id : null;
}

/**
 * On a node: the state its panel need not send again. There is none after an update, since the version before
 * kept only what it knew of: the panel then sends the whole of it once more.
 */
export const stateTakenIn = ({ config, db }: Pick<AppDeps, "config" | "db">): string | null =>
  getSetting(db, STATE_VERSION_SETTING) === config.version ? heldState(db) : null;

/**
 * A server that was a node and starts as a panel again, after `install.sh --leave`: the accounts and the
 * credentials its panel gave it go, so that it can be claimed like a new one. Its projects, its services
 * and the backups on its own disk stay.
 */
export function forgetPanel(deps: Pick<AppDeps, "config" | "db" | "secrets" | "now" | "logger">): void {
  if (deps.config.link !== null || heldState(deps.db) === null) {
    return;
  }
  deps.db.transaction((tx) => {
    tx.delete(users).run();
    handBackCredentials(deps, tx);
    keepEnvironments(tx, new Date(deps.now()));
    tx.delete(settings)
      .where(
        inArray(settings.key, [
          STATE_SETTING,
          STATE_VERSION_SETTING,
          TAKEN_SETTING,
          RELAY_SETTING,
          HELD_SETTING,
          CLOSED_SETTING,
          EPHEMERAL_SETTING,
          NETWORK_SETTING,
          REGISTRIES_SETTING,
          PIPELINE_SETTING,
        ]),
      )
      .run();
  });
  deps.logger.info("This server is no longer a node: it can be claimed as a panel of its own");
}

/**
 * On a node: makes what its panel decided true here. A project that is no longer in it goes only once
 * it is empty: whatever a panel sends, no service is ever lost to it.
 */
export async function applyState(deps: AppDeps, state: LinkState): Promise<void> {
  const now = new Date(deps.now());
  for (const { name, closedNetwork = false } of state.projects) {
    if (findProject(deps.db, name) === undefined) {
      await ensureProjectNetwork(deps.docker, { name, closedNetwork });
      const network = await ensureProxyNetwork(deps.docker, { name, closedNetwork });
      await joinProxyToNetworks(deps.docker, [network], (line) => deps.logger.info(line)).catch(
        (error: unknown) => {
          // The next deployment tries again, as for a project made on a panel.
          deps.logger.warn({ err: error, project: name }, "Could not connect the proxy to the new network");
        },
      );
    }
  }

  const closed = closedHere(deps);
  deps.db.transaction((tx) => {
    receiveUsers(tx, state.users, now);
    receiveProjects(deps, tx, state.projects, now);
    receiveKnownHosts(tx, state.knownHosts);
    receiveProviders(deps, tx, state.storageProviders);
    receiveGithubToken({ secrets: deps.secrets, now: deps.now, db: tx }, state.github);
    if (state.letsEncryptEmail !== null) {
      putSetting(tx, LETS_ENCRYPT_EMAIL_KEY, state.letsEncryptEmail, now);
    }
    putSetting(
      tx,
      TAKEN_SETTING,
      Object.fromEntries(state.projects.map(({ name, taken }) => [name, taken])) satisfies Taken,
      now,
    );
    putSetting(tx, STATE_SETTING, state.id, now);
    putSetting(tx, STATE_VERSION_SETTING, deps.config.version, now);
    putSetting(tx, RELAY_SETTING, state.relay, now);
    putSetting(tx, HELD_SETTING, state.held, now);
    putSetting(tx, CLOSED_SETTING, state.closed, now);
    putSetting(tx, EPHEMERAL_SETTING, state.ephemeral, now);
    putSetting(tx, PIPELINE_SETTING, state.pipeline ?? {}, now);
    holdNetwork(tx, state.network, now);
    keepElsewhere(
      deps,
      tx,
      state.registries.map((registry) => ({ ...registry, node: null })),
      now,
    );
  });

  await applyRelay(deps);
  await followClosed(deps, closed);
  privateNetworkOf(deps).refresh();
  await dropEmptyProjects(deps, new Set(state.projects.map(({ name }) => name)));
}

/** Writes the routes of the apps that were closed to visitors, or are now, and were not before. */
async function followClosed(deps: AppDeps, before: readonly string[]): Promise<void> {
  const now = closedHere(deps);
  const changed = [
    ...before.filter((name) => !now.includes(name)),
    ...now.filter((name) => !before.includes(name)),
  ];
  for (const name of changed) {
    const [projectName = "", serviceName = ""] = name.split("/");
    const record = findService(deps.db, projectName, serviceName);
    if (record !== undefined) {
      await writeProxyConfig(deps, { projectName, serviceName }, record.spec);
    }
  }
}

function receiveUsers(db: DbHandle, shared: LinkState["users"], now: Date): void {
  const known = db.select().from(users).all();
  const byId = new Map(shared.map((user) => [user.id, user]));
  for (const user of known) {
    const next = byId.get(user.id);
    // The secrets of the triggers it issued are in that person's hands: they go wherever they open.
    if (next === undefined || (next.issuedRevokedAt ?? 0) > (user.issuedRevokedAt?.getTime() ?? 0)) {
      revokeTriggersOfAccount(db, user.id, () => false, now);
    }
    if (next === undefined) {
      db.delete(users).where(eq(users.id, user.id)).run();
    } else {
      // An address and the ownership are each held by one account only, and may just have changed hands.
      db.update(users)
        .set({ email: `${user.id}@moving.invalid`, isOwner: false })
        .where(eq(users.id, user.id))
        .run();
    }
  }
  for (const { deactivatedAt, issuedRevokedAt, createdAt, ...user } of shared) {
    const values = {
      ...user,
      deactivatedAt: deactivatedAt === null ? null : new Date(deactivatedAt),
      issuedRevokedAt: issuedRevokedAt === null ? null : new Date(issuedRevokedAt),
      createdAt: new Date(createdAt),
      updatedAt: now,
    };
    db.insert(users)
      .values({ ...values, passwordHash: NO_PASSWORD })
      .onConflictDoUpdate({ target: users.id, set: values })
      .run();
  }
}

function receiveProjects(
  deps: Pick<AppDeps, "secrets">,
  db: DbHandle,
  shared: LinkState["projects"],
  now: Date,
): void {
  db.delete(projectMembers).run();
  for (const project of shared) {
    const existing = findProject(db, project.name);
    const env = existing === undefined ? null : openEnv(deps, existing.sealedEnv);
    const { closedNetwork = false } = project;
    if (existing === undefined) {
      db.insert(projects)
        .values({
          name: project.name,
          sealedEnv: sealEnv(deps, project.env),
          closedNetwork,
          createdAt: new Date(project.createdAt),
          updatedAt: now,
        })
        .run();
    } else if (
      env !== project.env ||
      existing.createdAt.getTime() !== project.createdAt ||
      existing.closedNetwork !== closedNetwork
    ) {
      const gone = valuesGone(parseEnvText(env ?? ""), parseEnvText(project.env));
      db.update(projects)
        .set({
          sealedEnv: sealEnv(deps, project.env),
          sealedRetired: sealRetired(deps, existing.sealedRetired, gone),
          closedNetwork,
          createdAt: new Date(project.createdAt),
          updatedAt: now,
        })
        .where(eq(projects.name, project.name))
        .run();
    }
    for (const member of project.members) {
      db.insert(projectMembers)
        .values({
          userId: member.user,
          projectName: project.name,
          role: member.role,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }
  }
}

function receiveKnownHosts(db: DbHandle, shared: LinkState["knownHosts"]): void {
  db.delete(gitKnownHosts).run();
  for (const host of shared) {
    db.insert(gitKnownHosts)
      .values({ ...host, createdAt: new Date(host.createdAt) })
      .run();
  }
}

/** Projects this node has no part in any more. One that holds anything stays, whatever the panel says. */
async function dropEmptyProjects(deps: AppDeps, wanted: ReadonlySet<string>): Promise<void> {
  const known = deps.db.select({ name: projects.name }).from(projects).all();
  for (const { name } of known) {
    if (wanted.has(name) || countServices(deps.db, name) > 0) {
      continue;
    }
    try {
      await removeProjectNetwork(deps, name, (line) => deps.logger.info(line));
      // Asked again: a service may have been made in it while its networks were going.
      if (countServices(deps.db, name) === 0) {
        deleteProject(deps.db, name);
        // Only an empty folder can go, so the volumes its former services left there stay.
        await rmdir(join(deps.config.dataDir, "projects", name)).catch(() => undefined);
      }
    } catch (error) {
      deps.logger.warn({ err: error, project: name }, "Could not remove a project this node no longer has");
    }
  }
}
