import {
  type ImagePreview,
  type ImageRefs,
  type ImageSource,
  type previewImageRequest,
  previewRules,
  type RepositoryRef,
  sortRefs,
} from "@opsifier/contract";
import type { z } from "zod";
import type { AppDeps } from "../../core/context";
import { requireProject } from "../services/service";
import { recipeOf } from "./plan";
import { explained, readFor } from "./reading";
import type { ImageRow } from "./repo";
import { requireImage } from "./settings";
import { assertReadable, readRefs, remoteOf, sourceKey } from "./source";

/** The most branches and tags an answer holds. Rules are weighed against all of them. */
const MAX_SHOWN_REFS = 2000;

/** Branches first, then tags with the highest numbers first, so that what is cut is what nobody looks for. */
function shown({ refs, cut }: { refs: RepositoryRef[]; cut: boolean }): ImageRefs {
  const sorted = sortRefs(refs);
  return { items: sorted.slice(0, MAX_SHOWN_REFS), cut: cut || sorted.length > MAX_SHOWN_REFS };
}

/** What the repository of an image has now. */
export const readImageRefs = async (
  deps: AppDeps,
  image: ImageRow,
  signal: AbortSignal,
): Promise<ImageRefs> => shown(await readFor(deps, [image], (remote) => readRefs(deps, remote, { signal })));

/** Another repository than any that is saved: no image's deploy key is shown there. */
async function readUnsaved(deps: AppDeps, source: ImageSource, signal: AbortSignal) {
  const readable = { source, sshKey: null };
  assertReadable(deps, readable);
  try {
    return await readRefs(deps, remoteOf(deps, readable), { signal });
  } catch (error) {
    throw (await explained(deps, source, error)).error;
  }
}

/** What rules would build out of a repository as it is now, before anybody saves them. */
export async function previewImage(
  deps: AppDeps,
  project: string,
  { image: name, source, rules, ...recipe }: z.output<typeof previewImageRequest>,
  signal: AbortSignal,
): Promise<ImagePreview> {
  requireProject(deps, project);
  const image = name === undefined ? undefined : requireImage(deps, project, name);
  const own = image !== undefined && (source === undefined || sourceKey(source) === sourceKey(image.source));
  const read = own
    ? await readFor(deps, [image], (remote) => readRefs(deps, remote, { signal }))
    : await readUnsaved(deps, source ?? (image as ImageRow).source, signal);
  const preview = previewRules(rules, read.refs);
  return {
    ...preview,
    rules: preview.rules.map((rule, index) => ({ ...rule, recipe: recipeOf(recipe, rules[index]) })),
    refs: shown(read),
  };
}
