import { MAIN_NODE, type PanelServer, type UpdatePanelServerRequest } from "@opsifier/contract";
import { z } from "zod";
import type { AppDeps } from "../../core/context";
import type { Db } from "../../core/db";
import { type AppError, conflict } from "../../core/errors";
import { type Access, canSeeProject } from "../access/rules";
import { listServiceIdentities } from "../services/repo";
import { getSetting, putSetting } from "../system/repo";
import { listNodeRows, type NodeRow } from "./repo";

const SETTING_KEY = "panel_server";

const stored = z.object({
  label: z.string().nullable(),
  place: z.string().nullable(),
  closed: z.boolean(),
});
type Stored = z.infer<typeof stored>;

function read(db: Db): Stored {
  const parsed = stored.safeParse(getSetting(db, SETTING_KEY));
  return parsed.success ? parsed.data : { label: null, place: null, closed: false };
}

/** What people call the panel's own server. Null when nobody gave it a name. */
export const ownServerName = (deps: Pick<AppDeps, "db">): string | null => read(deps.db).label;

/** What people call the panel's own server, where it is and whether new services go on it. */
export const panelServerOf = (deps: Pick<AppDeps, "db">, access: Access): PanelServer => ({
  ...read(deps.db),
  services: listServiceIdentities(deps.db).filter(({ projectName }) => canSeeProject(access, projectName))
    .length,
});

/** What somebody typed for a name or a place: nothing at all takes away the one there was. */
export const orNone = (text: string): string | null => (text === "" ? null : text);

export function updatePanelServer(
  deps: AppDeps,
  { label, place, closed }: UpdatePanelServerRequest,
  access: Access,
): PanelServer {
  const before = read(deps.db);
  const after: Stored = {
    label: label === undefined ? before.label : orNone(label),
    place: place === undefined ? before.place : orNone(place),
    closed: closed ?? before.closed,
  };
  putSetting(deps.db, SETTING_KEY, after, new Date(deps.now()));
  deps.actions.record({
    type: "node.update",
    title: closedTitle(after.label ?? "the panel's own server", before.closed, after.closed),
    actorEmail: access.principal.user.email,
  });
  return panelServerOf(deps, access);
}

/** The Activity line of a change to a server: closing one and opening it again say so. */
export const closedTitle = (server: string, before: boolean, after: boolean): string =>
  before === after
    ? `Change the settings of ${server}`
    : after
      ? `Close ${server} to new services`
      : `Open ${server} to new services again`;

const closedServer = (name: string, node: string): AppError =>
  conflict(
    "server_closed",
    `${name} takes no new service for now. Choose another server, or have an administrator open it again.`,
    { node: "This server takes no new service for now" },
    { node },
  );

/** Refuses to put something new on a server an administrator closed. The panel's own with null. */
export function assertTakesNew(deps: Pick<AppDeps, "db">, node: NodeRow | null): void {
  if (node !== null) {
    if (node.closed) {
      throw closedServer(node.name, node.name);
    }
    return;
  }
  const { closed, label } = read(deps.db);
  // Alone, it is the only place there is: closing it was about the nodes that have left since.
  if (closed && listNodeRows(deps.db).length > 0) {
    throw closedServer(label ?? "The panel's own server", MAIN_NODE);
  }
}
