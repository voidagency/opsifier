/** How long a project's own agent server may take to start before a message gives up on it. */
const WAIT_MS = 180_000;
const RETRY_MS = 4_000;

/** Thrown when the screen that sent a message is gone before the agent server was ready. */
export class LeftScreen extends Error {}

const isStarting = (error: unknown): boolean =>
  (error as { code?: unknown } | null)?.code === "studio_agent_starting";

const pause = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

/**
 * Runs `request`, waiting while the project's own agent server starts: it answers that it is starting
 * until it can take the request. Gives up once `alive` says the screen is gone.
 */
export async function whenAgentReady<Answer>(
  request: () => Promise<Answer>,
  { onWaiting, alive }: { onWaiting?: (waiting: boolean) => void; alive: () => boolean },
): Promise<Answer> {
  const until = Date.now() + WAIT_MS;
  for (;;) {
    try {
      const answer = await request();
      onWaiting?.(false);
      return answer;
    } catch (error) {
      if (!isStarting(error) || Date.now() > until) {
        onWaiting?.(false);
        throw error;
      }
      onWaiting?.(true);
      await pause(RETRY_MS);
      if (!alive()) {
        throw new LeftScreen();
      }
    }
  }
}
