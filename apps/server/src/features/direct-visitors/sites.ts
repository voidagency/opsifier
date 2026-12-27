import type { DirectObstacle, VisitorsPath } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { answeredNames, followersOf, readZones } from "../dns/names";
import { followedBy, lockOf, type OpenZone, zoneOf } from "../dns/records";
import { listAccountRows } from "../dns/repo";
import { findOpenMove } from "../project-move/repo";
import { isReservedForPanel } from "../server/panel-host";
import { siteRelaysOf } from "../site-relay/panel";
import { type DirectRow, listDirectRows } from "./repo";

/** A name something on a node answers on. */
export interface Site {
  name: string;
  /** The name of the node, and what of it answers. */
  node: string;
  services: Array<{ project: string; service: string }>;
  path: VisitorsPath;
  obstacle: DirectObstacle | null;
  /** What was decided or done about it. Undefined when nothing ever was. */
  row: DirectRow | undefined;
}

type Answered = ReturnType<typeof answeredNames>;

const routeOf = (name: string): { host: string; wildcard: boolean } =>
  name.startsWith("*.") ? { host: name.slice(2), wildcard: true } : { host: name, wildcard: false };

/**
 * Whether giving this name a record would take one from another name something here answers on. A name with
 * another under it exists as far as DNS is concerned, and gets nothing from a wildcard any more.
 */
function hidesAnother(name: string, open: OpenZone, answered: Answered): boolean {
  if (open.records.has(name)) {
    return false;
  }
  const names = [...open.records.keys()];
  let parent = name.slice(name.indexOf(".") + 1);
  while (parent.length > open.zone.name.length && parent.endsWith(`.${open.zone.name}`)) {
    const above = parent;
    if (
      answered.has(above) &&
      followedBy(above, open).follows !== null &&
      !names.some((one) => one.endsWith(`.${above}`))
    ) {
      return true;
    }
    parent = parent.slice(parent.indexOf(".") + 1);
  }
  return false;
}

/** Why a name is left where it leads. Null when it can be sent straight to its server. */
function obstacleOf(
  deps: AppDeps,
  name: string,
  node: string,
  { answered, zones }: { answered: Answered; zones: readonly OpenZone[] },
): DirectObstacle | null {
  const { host, wildcard } = routeOf(name);
  const by = answered.get(name)?.by ?? [];
  if (isReservedForPanel(deps, host, wildcard)) {
    return "panel_name";
  }
  if (wildcard) {
    return "wildcard";
  }
  if (by.some(({ project }) => project !== null && findOpenMove(deps.db, project) !== undefined)) {
    return "moving";
  }
  const isOnlyThere = (one: string) => answered.get(one)?.by.every((each) => each.node === node) === true;
  if (!isOnlyThere(name)) {
    return "shared";
  }
  const held = listAccountRows(deps.db).flatMap((row) => row.zones.map((zone) => ({ zone })));
  if (zoneOf(name, held) === null) {
    return "no_account";
  }
  const open = zoneOf(name, zones);
  if (open === null) {
    return "not_known";
  }
  const lock = lockOf(name, open);
  if (lock !== null) {
    return lock;
  }
  if (!followersOf(name, open, answered, zones).every(isOnlyThere)) {
    return "shared";
  }
  return hidesAnother(name, open, answered) ? "hides_another" : null;
}

/** Every name of every node, with the way its visitors take and whether that can be changed from here. */
export async function readSites(deps: AppDeps, nodeIds: ReadonlyMap<string, string>): Promise<Site[]> {
  const { zones } = await readZones(deps);
  const answered = answeredNames(deps.db);
  const rows = new Map(listDirectRows(deps.db).map((row) => [row.name, row]));
  const relays = siteRelaysOf(deps);
  return [...answered].flatMap(([name, { by }]) =>
    [...new Set(by.flatMap(({ node }) => (node === null ? [] : [node])))].flatMap((node): Site[] => {
      const nodeId = nodeIds.get(node);
      if (nodeId === undefined) {
        return [];
      }
      const row = rows.get(name);
      return [
        {
          name,
          node,
          services: by.flatMap(({ project, service, node: on }) =>
            on !== node || project === null || service === null ? [] : [{ project, service }],
          ),
          path: relays.pathOf(nodeId, routeOf(name)),
          obstacle: obstacleOf(deps, name, node, { answered, zones }),
          row: row?.nodeId === nodeId ? row : undefined,
        },
      ];
    }),
  );
}
