import type { AppDeps } from "../../core/context";
import type { DbHandle } from "../../core/db";
import { type AppError, conflict } from "../../core/errors";
import type { AppServiceSpec } from "../services/spec";
import { findProject, type ProjectRow } from "./repo";

/**
 * A project whose network is closed: nothing that runs in it reaches anything out of the server. Its two networks
 * lead nowhere else, which Docker sees to, and its services are on no other one. A port published on the server
 * would give a container another way, so there is none: the proxy reaches its sites on their own network.
 */
export type NetworkOwner = Pick<ProjectRow, "name" | "closedNetwork">;

export const hasClosedNetwork = (db: DbHandle, projectName: string): boolean =>
  findProject(db, projectName)?.closedNetwork === true;

/** What a service is compiled from: whatever it was set to elsewhere, one of a closed project publishes nothing. */
export const asPublished = <T extends Pick<AppServiceSpec, "ports" | "database">>(
  spec: T,
  { closedNetwork }: Pick<NetworkOwner, "closedNetwork">,
): T =>
  closedNetwork
    ? { ...spec, ports: [], database: spec.database === null ? null : { ...spec.database, exposedPort: 0 } }
    : spec;

export const closedNetworkRefusal = (projectName: string, why: string): AppError =>
  conflict("network_closed", `The network of ${projectName} is closed: ${why}`, undefined, {
    project: projectName,
  });

/** Before a port of the server is given to something of this project. */
export function assertMayPublish({ db }: Pick<AppDeps, "db">, projectName: string): void {
  if (hasClosedNetwork(db, projectName)) {
    throw closedNetworkRefusal(
      projectName,
      "none of its services publishes a port. Its sites answer on their domains, through the proxy.",
    );
  }
}
