import type { ActionContext } from "../../core/actions";

/** What one step of a move works with: where to say how it goes, and when to stop. */
export interface MoveContext {
  log(line: string): void;
  signal: AbortSignal;
}

/**
 * For what was written to run inside an Action, on a server where the move has none: the panel's own is
 * the only one there is, and it gets every line. The name finds no row, so nothing is noted under it.
 */
export const asAction = (ctx: MoveContext, move: string): ActionContext => ({
  id: `move-${move}`,
  log: ctx.log,
  signal: ctx.signal,
  phase: () => {},
  handOver: () => {},
  commit: () => {},
});

/**
 * Works on several at the same time, and says what each had to say as if they had come one after the
 * other. The first that fails stops the rest, and is the one that is told.
 */
export async function allTogether<T>(
  items: readonly T[],
  ctx: MoveContext,
  work: (item: T, ctx: MoveContext) => Promise<void>,
): Promise<void> {
  const held = items.map((): string[] => []);
  const over = items.map(() => false);
  let speaking = 0;
  const stop = new AbortController();
  const signal = AbortSignal.any([ctx.signal, stop.signal]);
  let failure: { error: unknown } | null = null;
  await Promise.all(
    items.map(async (item, index) => {
      const log = (line: string) => {
        if (index === speaking) {
          ctx.log(line);
        } else {
          held[index]?.push(line);
        }
      };
      try {
        await work(item, { log, signal });
      } catch (error) {
        failure ??= { error };
        stop.abort(error);
      }
      over[index] = true;
      while (over[speaking] === true) {
        speaking += 1;
        for (const line of held[speaking]?.splice(0) ?? []) {
          ctx.log(line);
        }
      }
    }),
  );
  if (failure !== null) {
    throw (failure as { error: unknown }).error;
  }
}
