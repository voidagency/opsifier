import type { AppDeps } from "../../core/context";
import type { ImageRow } from "./repo";

/** Keeps in the activity what was done to an image, with whoever did it. */
export function recordImage(
  deps: AppDeps,
  { projectName, name }: Pick<ImageRow, "projectName" | "name">,
  type: string,
  what: string,
): void {
  deps.actions.record({ type, title: `${what} ${projectName}/${name}`, projectName });
}
