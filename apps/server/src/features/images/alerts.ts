import { MAIN_NODE } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import type { AlertBook } from "../alerts/book";
import type { Tell } from "../alerts/disks";
import { watchOne } from "../alerts/telling";
import { eventsOf } from "../notifications/channel-events";
import { listChannels } from "../notifications/repo";
import { serverOfBuilder } from "./builders";
import { knownTroubles, registryNamed, type Standing, standingTroubles } from "./causes";
import {
  findBuilder,
  findDestination,
  type ImageRow,
  listDestinations,
  listImages,
  listOpenBuilds,
} from "./repo";
import { repositoryOf, sourceKey } from "./source";
import { hostOf, isOfTheHost, limitIn } from "./troubles";
import { isFollowed } from "./watch";

/**
 * Tells of what keeps images from being built: one message for one cause, with the number of images it
 * holds, and one once it is over. A build that fails for a reason of its own is told by the queue.
 */

const MINUTE_MS = 60_000;
/** Every repository has been read once by then, so the number of images is the whole of it. */
const SHARED_LASTS_MS = 6 * MINUTE_MS;
/** A panel is updated before its nodes, and whoever does so knows. */
const OUTDATED_LASTS_MS = 60 * MINUTE_MS;
/** Three readings in a row. */
const REPOSITORY_LASTS_MS = 15 * MINUTE_MS;
/** How many images a message names. */
const NAMED = 5;

const PREFIX = "images/";

const counted = (images: readonly unknown[]): string =>
  images.length === 1 ? "1 image" : `${images.length} images`;

function named(images: readonly ImageRow[]): string {
  const names = images.slice(0, NAMED).map(({ projectName, name }) => `${projectName}/${name}`);
  const more = images.length - names.length;
  return `${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** What a server is called in a message, where the panel's own has the name of the panel. */
const calledIn = (server: string, panelServer: string): string =>
  server === MAIN_NODE ? panelServer : server;

/** The cause in a few words. What it keeps from being done comes after. */
function inShort({ kind, name, problem: { code, params } }: Standing, server: string): string {
  switch (code) {
    case "github_refused":
      return "GitHub refuses the panel's account";
    case "github_missing":
      return "The panel has no GitHub account";
    case "repository_host_unreachable":
      return `${name} does not answer`;
    case "registry_access":
      return `The registry ${name} refuses the panel's account`;
    case "registry_no_answer":
      return `The registry ${name} does not answer`;
    case "registry_limited":
      return `The registry ${name} takes no more requests from ${server} for now`;
    case "server_disk_low":
    case "code_disk_low":
      return `The disk of ${server} is nearly full`;
    case "panel_disk_low":
      return "The disk of the panel's server is nearly full";
    case "server_cut_off":
      return `${server} can't reach ${params?.host}`;
    case "server_unreachable":
      return `${server} can't be reached`;
    case "server_outdated":
      return `${server} runs another version than the panel`;
    default:
      return kind === "registry"
        ? `The registry ${name} can't be used`
        : `The image builder of ${server} does not start`;
  }
}

/** What to say once a cause is over. Null when what it was about is gone, and there is nothing to say. */
function whatIsBack(deps: AppDeps, about: string, panelServer: string): string | null {
  const [kind = ""] = about.split(":", 1);
  const subject = about.slice(kind.length + 1);
  const images = listImages(deps.db);
  const serverNamed = (id: string): string | null => {
    const builder = findBuilder(deps.db, id);
    const server = builder === undefined ? null : serverOfBuilder(deps, builder);
    return server === null ? null : calledIn(server, panelServer);
  };
  switch (kind) {
    case "host":
      return images.some(({ source }) => hostOf(source) === subject)
        ? `Images from ${subject} can be built again`
        : null;
    case "registry": {
      const limit = limitIn(subject);
      if (limit !== null) {
        const server = serverNamed(limit.builderId);
        const name = registryNamed(limit.address, listDestinations(deps.db));
        return server === null ? null : `Builds on ${server} go to the registry ${name} again`;
      }
      const registry = findDestination(deps.db, subject);
      return registry === undefined ? null : `Images can go to the registry ${registry.name} again`;
    }
    case "repository": {
      const image = images.find((each) => isFollowed(each) && sourceKey(each.source) === subject);
      return image === undefined ? null : `The repository ${repositoryOf(image.source)} can be read again`;
    }
    case "gone":
      // Somebody chose another one, and knows.
      return null;
    default: {
      const server = serverNamed(subject);
      return server === null ? null : `${server} can build images again`;
    }
  }
}

/** The repositories the panel follows and can't read for a reason of their own, with their images. */
function unreadable(deps: AppDeps): Map<string, ImageRow[]> {
  const found = new Map<string, ImageRow[]>();
  for (const image of listImages(deps.db)) {
    if (isFollowed(image) && image.repositoryProblem != null && !isOfTheHost(image.repositoryProblem)) {
      const key = sourceKey(image.source);
      found.set(key, [...(found.get(key) ?? []), image]);
    }
  }
  return found;
}

/** The servers that are no longer the panel's, with the images that have something to build since. */
function leftBehind(deps: AppDeps): Map<string, ImageRow[]> {
  const waiting = new Set(listOpenBuilds(deps.db).map(({ image }) => image.id));
  const found = new Map<string, ImageRow[]>();
  for (const image of listImages(deps.db)) {
    if (image.lostServer !== null && waiting.has(image.id)) {
      found.set(image.lostServer, [...(found.get(image.lostServer) ?? []), image]);
    }
  }
  return found;
}

/** A node that is away is told of already, except to those who asked not to hear of it. */
const toThoseNotTold =
  (deps: AppDeps, tell: Tell): Tell =>
  (event) => {
    for (const channel of listChannels(deps.db)) {
      if (!eventsOf(channel).serverUnreachable) {
        tell(event, { channelId: channel.id });
      }
    }
  };

/** One look, once a minute with those at everything else. */
export function watchImages(deps: AppDeps, book: AlertBook, tell: Tell, panelServer: string): void {
  const now = new Map<string, { lastsMs: number; title: string; body: string }>();
  for (const trouble of knownTroubles(deps)) {
    const { kind, subject, server, problem, images } = trouble;
    const away = problem.code === "server_unreachable";
    now.set(`${PREFIX}${away ? "away" : kind}:${subject}`, {
      lastsMs: problem.code === "server_outdated" ? OUTDATED_LASTS_MS : SHARED_LASTS_MS,
      title: `${inShort(trouble, calledIn(server ?? "", panelServer))}: ${counted(images)} can't be built`,
      body: `${problem.message}\nWaiting for it: ${named(images)}. Their builds start by themselves once this is over.`,
    });
  }
  for (const [server, images] of leftBehind(deps)) {
    now.set(`${PREFIX}gone:${server}`, {
      lastsMs: SHARED_LASTS_MS,
      title: `${server} is no longer one of the panel's servers: ${counted(images)} can't be built`,
      body: `Waiting for another server: ${named(images)}. Choose one in the settings of each.`,
    });
  }
  for (const [key, images] of unreadable(deps)) {
    const [first] = images as [ImageRow, ...ImageRow[]];
    now.set(`${PREFIX}repository:${key}`, {
      lastsMs: REPOSITORY_LASTS_MS,
      title: `The repository ${repositoryOf(first.source)} can't be read: ${counted(images)} can't be built`,
      body: `${first.repositoryProblem?.message}\nWhat is pushed there is not built any more: ${named(images)}.`,
    });
  }
  for (const id of new Set([...now.keys(), ...book.known(PREFIX)])) {
    const wrong = now.get(id);
    const about = id.slice(PREFIX.length);
    const back = wrong === undefined ? whatIsBack(deps, about, panelServer) : null;
    if (wrong === undefined && back === null) {
      continue;
    }
    watchOne(book, about.startsWith("away:") ? toThoseNotTold(deps, tell) : tell, {
      id,
      ok: wrong === undefined,
      lastsMs: wrong?.lastsMs ?? 0,
      name: "imageBuildFailed",
      wrong: { title: wrong?.title ?? "", body: wrong?.body ?? "" },
      back,
    });
  }
}

/** What to add to the word that a node is away: how many images it was to build. */
export function heldWhileAway(deps: AppDeps, nodeId: string): string {
  const trouble = standingTroubles(deps).find(({ kind, subject }) => kind === "server" && subject === nodeId);
  return trouble === undefined
    ? ""
    : `\n${counted(trouble.images)} can't be built meanwhile: ${named(trouble.images)}. Their builds wait for it.`;
}
