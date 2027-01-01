import { setTimeout as sleep } from "node:timers/promises";
import type { DockerDriver, PullOptions } from "./driver";

/** Shortened by tests. */
export const pullTiming = { againAfterMs: [5_000, 20_000] };

/** How Docker and BuildKit say that they could not talk to a registry at all. One that says no is another matter. */
export const CUT_OFF =
  /dial tcp|i\/o timeout|no such host|connection (?:refused|reset|timed out)|network is unreachable|tls handshake timeout|failed to do request|could not resolve host|temporary failure in name resolution|EAI_AGAIN|ENOTFOUND/i;

/**
 * The registry stopped in the middle of what it was sending, or took the question and said nothing, or what stands
 * before it says that it isn't there. In the words of both image stores Docker has.
 */
const AWAY =
  /(?:unexpected |: )eof\b|client\.timeout exceeded|context deadline exceeded|\b50[234] (?:bad gateway|service unavailable|gateway time-?out)/i;
/** A certificate they don't take, or a registry that doesn't speak HTTPS, is the same a moment later. */
const FOR_GOOD = /x509: |http response to https client/i;

/**
 * Pulls an image, and asks for it again when the way to its registry was cut: one question that a name server leaves
 * without an answer is no reason for a deployment to fail. What had come before the cut is not fetched twice.
 */
export async function pullPatiently(
  docker: Pick<DockerDriver, "pullImage">,
  ref: string,
  options: PullOptions,
  log: (line: string) => void,
): Promise<void> {
  for (const waitMs of pullTiming.againAfterMs) {
    try {
      return await docker.pullImage(ref, options);
    } catch (error) {
      options.signal?.throwIfAborted();
      const said = error instanceof Error ? error.message : String(error);
      if (!(CUT_OFF.test(said) || AWAY.test(said)) || FOR_GOOD.test(said)) {
        throw error;
      }
      log(`${said}. Its registry is asked again in ${Math.ceil(waitMs / 1000)} seconds`);
      await sleep(waitMs, undefined, { signal: options.signal });
    }
  }
  await docker.pullImage(ref, options);
}
