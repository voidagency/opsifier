/** What the proxy answers while it has not found a service that just started. */
const NOT_YET = new Set([404, 502, 503, 504]);
/**
 * A page that is missing may also be what the version did to the site, and nobody wants to leave it that way for
 * minutes. It gets the time some servers take to put a site in place once they listen, and no more.
 */
const MISSING_MS = 15_000;
const PAUSE_MS = 1_000;

/**
 * Gives a site that was just deployed the time to answer, so that its pages are judged and not its start.
 * `ask` answers with the status of a page, or null when nothing does. `missingMs` is how long a page that is
 * missing is waited for.
 */
export async function untilSettled(
  ask,
  patienceMs,
  {
    missingMs = MISSING_MS,
    onWait = () => {},
    now = Date.now,
    pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {},
) {
  const until = now() + patienceMs;
  let missingSince = null;
  for (let attempt = 1; now() < until; attempt += 1) {
    const status = await ask();
    if (status !== null && !NOT_YET.has(status)) {
      return;
    }
    missingSince = status === 404 ? (missingSince ?? now()) : null;
    if (missingSince !== null && now() - missingSince >= missingMs) {
      return;
    }
    if (attempt === 1) {
      onWait();
    }
    await pause(PAUSE_MS);
  }
}
