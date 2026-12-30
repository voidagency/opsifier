import { randomBytes } from "node:crypto";
import { type ImageSignal, type IssuedImageSignal, imageSignalPath } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { conflict, notFound, unauthorized } from "../../core/errors";
import { GithubError, type HookTarget } from "../github/client";
import { getGithubToken } from "../github/service";
import { parsePayload } from "../service-tabs/deployments/delivery";
import { isValidHubSignature } from "../service-tabs/deployments/trigger";
import { newHookId } from "../service-tabs/deployments/webhook";
import { WEBHOOK_SECRET_CONTEXT } from "../service-tabs/source/stored";
import { githubOf } from "./github";
import { recordImage } from "./record";
import { findImageById, type ImageRow, updateImageRow } from "./repo";
import { sourceKey } from "./source";
import { isFollowed, watchOf } from "./watch";

/**
 * How a Git host tells the panel of a push, for an image that would rather not wait for the next look.
 *
 * A signal can do one thing: have the panel read the repository the image already has. Neither its words
 * nor its sender decide what is built. So one that is sent twice does no harm, and one goes on working once
 * the account of whoever made it is gone, unlike the webhook of a service, which deploys.
 */

export const toSignal = ({ signal, signalId, source }: ImageRow): ImageSignal | null =>
  signal === null || signalId === null
    ? null
    : {
        path: imageSignalPath(signalId),
        managed: signal.githubId !== null,
        paused: signal.repository !== sourceKey(source),
        createdAt: signal.createdAt,
      };

/** `github.com/acme/shop`, as GitHub's API names it. */
const onGithub = (repository: string): string => repository.slice(repository.indexOf("/") + 1);

/** Puts the signal on GitHub, or changes the one the panel put there. An account may well not have the right. */
async function putOnGithub(
  deps: AppDeps,
  { source, signal }: ImageRow,
  target: HookTarget,
): Promise<{ githubId: number | null; refusal: string | null }> {
  const token = getGithubToken(deps);
  if (source.type !== "github" || token === null) {
    return { githubId: null, refusal: null };
  }
  const github = githubOf(deps);
  const { repository } = source;
  const own = signal !== null && signal.repository === sourceKey(source) ? signal.githubId : null;
  try {
    if (own !== null) {
      try {
        await github.updateHook(token, repository, own, target);
        return { githubId: own, refusal: null };
      } catch (error) {
        if (!(error instanceof GithubError && error.status === 404)) {
          throw error;
        }
        // Somebody deleted it there.
      }
    }
    return { githubId: await github.createHook(token, repository, target), refusal: null };
  } catch (error) {
    if (!(error instanceof GithubError)) {
      throw error;
    }
    return { githubId: null, refusal: error.message };
  }
}

/** Has GitHub stop calling. What it still sends is refused from now on, so a failure here costs nothing. */
export async function takeOffGithub(deps: AppDeps, { signal }: Pick<ImageRow, "signal">): Promise<void> {
  const token = getGithubToken(deps);
  if (signal === null || signal.githubId === null || token === null) {
    return;
  }
  try {
    await githubOf(deps).deleteHook(token, onGithub(signal.repository), signal.githubId);
  } catch (error) {
    deps.logger.warn({ err: error, repository: signal.repository }, "Could not remove a GitHub webhook");
  }
}

/** Makes the signal of an image, or gives it another secret. Its address stays the same. */
export async function issueSignal(
  deps: AppDeps,
  image: ImageRow,
  origin: string,
): Promise<IssuedImageSignal> {
  const id = image.signalId ?? newHookId();
  const secret = randomBytes(32).toString("hex");
  const { githubId, refusal } = await putOnGithub(deps, image, {
    url: `${origin}${imageSignalPath(id)}`,
    secret,
  });
  const signal = {
    sealedSecret: deps.secrets.seal(secret, WEBHOOK_SECRET_CONTEXT),
    repository: sourceKey(image.source),
    githubId,
    createdAt: new Date(deps.now()).toISOString(),
  };
  // GitHub took its time to answer.
  const now = findImageById(deps.db, image.id);
  if (now === undefined || sourceKey(now.source) !== signal.repository) {
    await takeOffGithub(deps, { signal });
    throw now === undefined
      ? notFound("No such image.")
      : conflict("source_changed", "The repository of this image has just changed. Try again.");
  }
  const updated = updateImageRow(deps.db, image.id, {
    signalId: id,
    signal,
    // What was pushed while nobody looked is no news.
    ...(isFollowed(now) ? {} : { knownRepository: null, watchedAt: null }),
  });
  recordImage(deps, image, "image.signal", "Set up the push signal of image");
  return {
    signal: toSignal(updated ?? now) as ImageSignal,
    secret: githubId === null ? secret : null,
    refusal,
  };
}

export async function removeSignal(deps: AppDeps, image: ImageRow): Promise<void> {
  if (image.signal === null) {
    throw notFound("This image has no signal.");
  }
  updateImageRow(deps.db, image.id, { signalId: null, signal: null });
  recordImage(deps, image, "image.signal", "Remove the push signal of image");
  await takeOffGithub(deps, image);
}

/** What GitHub calls the deliveries that follow a push. Another host may not say. */
const PUSHES: ReadonlySet<string | undefined> = new Set([undefined, "push", "create"]);

export interface Delivery {
  body: Buffer;
  /** GitHub and Gitea sign under the first name, Bitbucket under the second. */
  signature: string | undefined;
  event: string | undefined;
  contentType: string | undefined;
}

/** What it says of the push, for the history. Whatever it is, the repository is read. */
function pushedIn({ body, contentType }: Delivery): { ref: string | null; login: string | null } {
  try {
    const { ref, sender } = parsePayload(body, contentType);
    const login = sender?.login;
    return {
      ref: typeof ref === "string" && ref.startsWith("refs/") ? ref : null,
      login: typeof login === "string" ? login.slice(0, 64) : null,
    };
  } catch {
    return { ref: null, login: null };
  }
}

/** Says whether the panel goes and looks. Nothing is done for a delivery that isn't signed with the secret. */
export function hear(deps: AppDeps, image: ImageRow, delivery: Delivery): boolean {
  const { signal } = image;
  if (
    signal === null ||
    !isValidHubSignature(
      delivery.signature,
      delivery.body,
      deps.secrets.unseal(signal.sealedSecret, WEBHOOK_SECRET_CONTEXT),
    )
  ) {
    throw unauthorized("invalid_signature", "This delivery's signature does not match.");
  }
  if (signal.repository !== sourceKey(image.source)) {
    throw conflict(
      "signal_paused",
      "The repository of this image changed since this signal was made. Make it again in the image's settings.",
    );
  }
  if (!PUSHES.has(delivery.event)) {
    return false;
  }
  watchOf(deps).heard(image, pushedIn(delivery));
  return true;
}
