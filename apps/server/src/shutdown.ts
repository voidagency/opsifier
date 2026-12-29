import type { Server, ServerResponse } from "node:http";
import { Server as NetServer, type Socket } from "node:net";

/** For the request that may just be on its way on a connection that said nothing yet. */
const SILENT_MS = 250;
const LOOK_EVERY_MS = 50;

/** The connections that did not end by themselves. */
export interface CutConnections {
  /** Those on which nothing was ever asked. */
  silent: number;
  /** Those still open at the end of the time they had. */
  late: number;
}

/** Whether an answer is written to its end, and the other side hasn't taken it whole yet. */
const isBeingSent = (answer: ServerResponse): boolean =>
  answer.writableEnded && !answer.writableFinished && answer.socket !== null;

/**
 * What is connected to a server, known so that closing it can't take for ever. Node waits for every
 * connection it doesn't think idle, and has no limit for that. It counts among them one on which nothing
 * was ever asked, though a proxy opens such connections in advance and keeps them for a minute and a half,
 * and a screen that has gone to sleep, which never answers that it is leaving.
 */
export class OpenConnections {
  /** Each with the answers it is still owed. */
  private readonly sockets = new Map<Socket, Set<ServerResponse>>();

  constructor(readonly server: Server) {
    server.on("connection", (socket) => {
      this.sockets.set(socket, new Set());
      // Its answers go with it: one that was waiting for its turn never says that it is over.
      socket.once("close", () => this.sockets.delete(socket));
    });
    server.on("request", ({ socket }, answer) => {
      const owed = this.sockets.get(socket);
      owed?.add(answer);
      answer.once("close", () => owed?.delete(answer));
    });
  }

  /**
   * Takes nothing in any more, lets what is being answered end, and cuts what is still open after
   * `limitMs`. Resolves once nothing is connected.
   */
  async close(limitMs: number): Promise<CutConnections> {
    const startedAt = performance.now();
    const cut: CutConnections = { silent: 0, late: 0 };
    // An HTTP server's own `close()` also ends the connections it thinks idle, which `look` does with more care.
    const closed = new Promise<void>((resolve) =>
      NetServer.prototype.close.call(this.server, () => resolve()),
    );
    const looking = setInterval(() => {
      // Once what has come in is read: a process that was busy meanwhile would take it for silence.
      setImmediate(() => this.look(performance.now() - startedAt, limitMs, cut));
    }, LOOK_EVERY_MS);
    await closed;
    clearInterval(looking);
    return cut;
  }

  private look(elapsed: number, limitMs: number, cut: CutConnections): void {
    const isOver = elapsed >= limitMs;
    const beingSent = [...this.sockets].filter(([, owed]) => [...owed].some(isBeingSent));
    if (isOver) {
      cut.late += beingSent.length;
      for (const [socket] of beingSent) {
        socket.destroy();
      }
    }
    // One that has had its answer would otherwise be kept for the next request, which can't come. Node also
    // calls idle one whose answer is written but not sent yet, so all of them wait for the last to have left.
    if (isOver || beingSent.length === 0) {
      this.server.closeIdleConnections();
    }
    for (const socket of this.sockets.keys()) {
      if (socket.destroyed) {
        continue;
      }
      if (elapsed >= SILENT_MS && socket.bytesRead === 0) {
        cut.silent += 1;
        socket.destroy();
      } else if (isOver) {
        cut.late += 1;
        socket.destroy();
      }
    }
  }
}

export interface StoppingPart {
  name: string;
  stop(): void | Promise<void>;
}

/** How long each part gets to stop, and all of them together. */
export interface StopLimits {
  eachMs: number;
  allMs: number;
}

/**
 * Stops one part after the other, and goes on without one that takes too long: the process ends right
 * after, so what it was in the middle of was going to be cut short. Every part is told, even once there is
 * no time left to wait for any.
 */
export async function stopParts(
  parts: readonly StoppingPart[],
  limits: StopLimits,
  onLate: (name: string) => void,
): Promise<void> {
  const endAt = performance.now() + limits.allMs;
  for (const part of parts) {
    const stopping = part.stop();
    if (stopping === undefined) {
      continue;
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((resolve) => {
      const left = Math.max(0, endAt - performance.now());
      timer = setTimeout(() => resolve("late"), Math.min(limits.eachMs, left));
    });
    try {
      if ((await Promise.race([stopping, late])) === "late") {
        // Whatever still goes wrong with it is left behind too.
        stopping.catch(() => {});
        onLate(part.name);
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
