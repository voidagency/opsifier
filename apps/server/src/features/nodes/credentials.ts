import type { NodeCredentials } from "@opsifier/contract";
import { eq } from "drizzle-orm";
import type { AppDeps } from "../../core/context";
import type { Db, DbHandle } from "../../core/db";
import { nodeDestinations } from "../../core/db/schema";
import type { LinkState } from "../../core/link/protocol";
import { getGithubStatus, receiveGithubToken, shareGithubToken } from "../github/service";
import { listProviderRows } from "../storage-providers/repo";
import { receiveProviders, shareProviders } from "../storage-providers/service";
import { findNode, type NodeRow, updateNodeRow } from "./repo";

/**
 * What a node holds of this panel's own: its GitHub account and its backup destinations. Each is copied to
 * the node's server, where whoever controls that server can read it. So a node has the ones an
 * administrator gave it and no other, whatever its services would need, and hands them back when it leaves.
 */

const destinationsOf = (db: DbHandle, nodeId: string): ReadonlySet<string> =>
  new Set(
    db
      .select({ id: nodeDestinations.providerId })
      .from(nodeDestinations)
      .where(eq(nodeDestinations.nodeId, nodeId))
      .all()
      .map(({ id }) => id),
  );

/** Everything there is to give, and what this node was given. */
export function credentialsOf(deps: Pick<AppDeps, "db">, node: NodeRow): NodeCredentials {
  const { login } = getGithubStatus(deps);
  const given = destinationsOf(deps.db, node.id);
  return {
    github: login === null ? null : { login, given: node.githubLogin === login },
    destinations: listProviderRows(deps.db)
      .filter(({ builtIn }) => !builtIn)
      .map(({ id, name }) => ({ id, name, given: given.has(id) })),
  };
}

/** The same with the secrets themselves, for its engine. */
export function credentialsFor(
  deps: Pick<AppDeps, "db" | "secrets">,
  nodeId: string,
): Pick<LinkState, "github" | "storageProviders"> {
  const login = findNode(deps.db, nodeId)?.githubLogin ?? null;
  const { login: current } = getGithubStatus(deps);
  return {
    github: login !== null && login === current ? shareGithubToken(deps) : null,
    storageProviders: shareProviders(deps, destinationsOf(deps.db, nodeId)).sort((a, b) =>
      a.id.localeCompare(b.id),
    ),
  };
}

/** From now on the node holds these and nothing else. */
export function setCredentials(
  db: Db,
  nodeId: string,
  held: { github: string | null; destinations: readonly string[] },
  now: Date,
): void {
  db.transaction((tx) => {
    updateNodeRow(tx, nodeId, { githubLogin: held.github, updatedAt: now });
    tx.delete(nodeDestinations).where(eq(nodeDestinations.nodeId, nodeId)).run();
    for (const providerId of new Set(held.destinations)) {
      tx.insert(nodeDestinations).values({ nodeId, providerId }).run();
    }
  });
}

/** On a node that leaves its panel: nothing it was given stays. Its backups to those destinations stop. */
export function handBackCredentials(deps: Pick<AppDeps, "secrets" | "now">, db: DbHandle): void {
  receiveGithubToken({ secrets: deps.secrets, now: deps.now, db }, null);
  receiveProviders(deps, db, []);
}
