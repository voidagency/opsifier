import type { DbHandle } from "../../core/db";
import { listProjects } from "../projects/repo";
import { roomForProjectName } from "../services/service";

const MAX_PROJECT_NAME = 40;
/** How many names are tried for one copy before the refusal of the last one is what is said. */
export const MAX_NAMES_TRIED = 5;

/**
 * What a server says of a name that something else there answers to, that a network which leads out still has, or
 * under which it keeps the volumes of a project that went: the next one may do.
 */
const NAME_TAKEN: ReadonlySet<string> = new Set([
  "project_exists",
  "node_project_exists",
  "address_taken",
  "network_closed",
  "name_holds_kept_data",
]);
export const isNameTaken = (code: string | undefined): boolean => code !== undefined && NAME_TAKEN.has(code);

/**
 * What to call a copy that the panel makes for a while: after its source, with a word for what it is for and the first
 * number that is free, so that the sites of such copies keep the same few addresses.
 */
export function nameForCopy(
  db: DbHandle,
  { source, word, services }: { source: string; word: string; services: readonly string[] },
  taken: Iterable<string>,
): string {
  const room = Math.min(MAX_PROJECT_NAME, roomForProjectName(services));
  const known = new Set([...listProjects(db).map(({ name }) => name), ...taken]);
  for (let number = 1; ; number += 1) {
    const end = `${word}-${number}`;
    const start = source.slice(0, Math.max(0, room - end.length - 1)).replace(/-+$/, "");
    const name = start === "" ? end : `${start}-${end}`;
    if (!known.has(name)) {
      return name;
    }
  }
}
