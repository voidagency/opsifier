import type { Duplex } from "node:stream";

/**
 * What a panel asks the engine of a node for, to be connected to that server's own proxy. Whoever asks
 * names no address: there is one place this leads to.
 */
export const PROXY_DOOR = "proxy.opsifier.internal:443";

/** Makes one connection of two: what comes in at either goes out at the other, until both have ended. */
export function joinStreams(one: Duplex, other: Duplex): void {
  const follow = (from: Duplex, to: Duplex) => {
    // What went wrong shows in how it closes.
    from.on("error", () => {});
    from.once("close", () => {
      if (from.readableEnded) {
        // All it said is on its way out. Nobody is left there for what may still come from the other end.
        to.resume();
      } else {
        to.destroy();
      }
    });
    from.pipe(to);
  };
  follow(one, other);
  follow(other, one);
}
