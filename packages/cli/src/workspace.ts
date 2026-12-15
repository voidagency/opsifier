import { BOX_WORKSPACE_PATH } from "@opsifier/contract";

/**
 * A folder of a box's workspace, which the panel writes from the workspace down: `web`, and `.` for the
 * workspace itself. Inside the box, and to whoever works in it, the same one is `/workspace/web`.
 */

/** The folder as it is found inside the box. */
export const workspacePath = (folder: string): string =>
  folder === "." ? BOX_WORKSPACE_PATH : `${BOX_WORKSPACE_PATH}/${folder}`;

/**
 * The folder as the panel writes it, from `/workspace/web`, `./web` or `web/`. Anything else is left as
 * it was given, for the panel to refuse: a path somewhere else in the box, or one that goes back up.
 */
export function workspaceFolderFrom(value: string): string {
  const path = value.trim();
  const inside = path === BOX_WORKSPACE_PATH || path.startsWith(`${BOX_WORKSPACE_PATH}/`);
  const folder = (inside ? path.slice(BOX_WORKSPACE_PATH.length).replace(/^\/+/, "") : path)
    .replace(/^(?:\.\/+)+/, "")
    .replace(/([^/])\/+$/, "$1");
  return folder === "" && path !== "" ? "." : folder;
}
