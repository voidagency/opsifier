import { companionsByEngine, deploymentActionTypes } from "@opsifier/contract";
import { PROXY_IMAGE } from "../../bootstrap/specs";
import type { AppDeps } from "../../core/context";
import type { ContainerInfo, ImageInfo } from "../../core/docker";
import { readJournal } from "../panel-update/journal";
import { companionImage } from "../services/compile/database/companions";
import { repositoryOf } from "../services/image-identity";
import { isAnyActive, listServiceRecords } from "../services/repo";
import { getSetting, putSetting } from "../system/repo";
import { PANEL_SERVICE } from "./disk";

/**
 * The images the panel has fetched rather than built. Each new version of a service, of a stack's
 * container or of the panel itself leaves the one before on the disk, under a name that says nothing of
 * the panel. They are known by where they come from: the repositories of what the panel runs.
 */

const REPOSITORIES_KEY = "fetched_repositories";
const MAX_REPOSITORIES = 1024;
/** What the panel names itself, which no registry has. */
const OWN_IMAGE_PREFIX = "opsifier/";

/** An image nothing needs any more, and that can be fetched again for as long as its registry has it. */
export interface LeftBehind {
  label: string;
  /** The names to take away. Those of a repository the panel never used stay, and the image with them. */
  references: string[];
}

const isPanels = ({ labels }: ContainerInfo): boolean =>
  labels["com.docker.swarm.service.name"] === PANEL_SERVICE ||
  Object.keys(labels).some((label) => label.startsWith("opsifier."));

function readRepositories(deps: Pick<AppDeps, "db">): string[] {
  const stored = getSetting(deps.db, REPOSITORIES_KEY);
  return Array.isArray(stored) ? stored.filter((name): name is string => typeof name === "string") : [];
}

/**
 * Notes where what the panel runs came from, while it runs. A project that is removed, or moved to another
 * server, leaves its images behind and nothing else that would tell whose they were.
 */
export function rememberRepositories(
  deps: Pick<AppDeps, "db" | "now">,
  containers: readonly ContainerInfo[],
): ReadonlySet<string> {
  const names = [
    ...containers.filter(isPanels).map(({ image }) => image),
    ...listServiceRecords(deps.db).flatMap(({ spec, deployed }) => [
      ...(spec.source?.type === "image" ? [spec.source.image] : []),
      ...(deployed === null ? [] : [deployed.image]),
    ]),
  ];
  const known = new Set(readRepositories(deps));
  const before = known.size;
  for (const name of names) {
    // A container started from an image by its id has no name to tell a repository from.
    if (name !== "" && !name.startsWith("sha256:") && !name.startsWith(OWN_IMAGE_PREFIX)) {
      known.add(repositoryOf(name));
    }
  }
  if (known.size !== before) {
    putSetting(deps.db, REPOSITORIES_KEY, [...known].slice(-MAX_REPOSITORIES), new Date(deps.now()));
  }
  return known;
}

/**
 * What the panel starts by itself, whether or not it runs now: its proxy, the databases' web tools, and
 * the two versions its last update was between, the earlier one being the way back.
 */
export function panelImages(deps: Pick<AppDeps, "config">): string[] {
  const journal = readJournal(deps.config);
  return [
    PROXY_IMAGE,
    ...Object.values(companionsByEngine).flat().map(companionImage),
    ...(journal === null ? [] : [journal.fromImage, journal.toImage]),
  ];
}

/** Whether something is about to start from an image it has just fetched, or found here. */
export const isFetching = (deps: Pick<AppDeps, "db">): boolean =>
  isAnyActive(deps.db, [...deploymentActionTypes, "panel.update"]);

const namesOf = (image: ImageInfo): string[] => [...new Set([...image.tags, ...(image.digests ?? [])])];

/** A reference the way Docker lists it, or the exact content it names when it names one. */
function meantBy(reference: string): string {
  const [name = "", content] = reference.startsWith("sha256:") ? ["", reference] : reference.split("@");
  if (content !== undefined) {
    return content;
  }
  const tag = name.slice(name.lastIndexOf("/") + 1).split(":")[1] ?? "latest";
  return `${repositoryOf(name)}:${tag}`;
}

/** Whether one of these references is this image: by its id, one of its names or the content it is pinned to. */
export function isNamedBy(image: ImageInfo, references: ReadonlySet<string>): boolean {
  const names = new Set([image.id, ...namesOf(image).map(meantBy)]);
  return [...references].some((reference) => names.has(meantBy(reference)));
}

/** A digest in full is longer than the line it is shown on. */
function labelOf(name: string): string {
  const [repository, content] = name.split("@");
  return content === undefined ? name : `${repository} ${content.replace(/^sha256:/, "").slice(0, 12)}`;
}

/**
 * Which of these images, that nothing uses or needs, came from one of those repositories. Docker has to say
 * that it fetched them: one built or loaded here under the same name may be the only copy there is.
 */
export async function findLeftBehind(
  deps: Pick<AppDeps, "docker">,
  unused: readonly ImageInfo[],
  repositories: ReadonlySet<string>,
): Promise<Map<string, LeftBehind>> {
  const found = new Map<string, LeftBehind>();
  for (const image of unused) {
    if (!namesOf(image).some((name) => repositories.has(repositoryOf(name)))) {
      continue;
    }
    const origins = new Set((await deps.docker.imageOrigins(image.id)).map(repositoryOf));
    const fetched = (name: string) => {
      const repository = repositoryOf(name);
      return repositories.has(repository) && origins.has(repository);
    };
    const tags = image.tags.filter(fetched);
    const references = tags.length > 0 ? tags : (image.digests ?? []).filter(fetched);
    const [first] = references;
    if (first !== undefined) {
      found.set(image.id, { label: labelOf(first), references });
    }
  }
  return found;
}
