import { setTimeout as sleep } from "node:timers/promises";

/** How long an error that nobody waits for may still take to come out once the work is over. */
const LATE_MS = 50;

/**
 * What would have ended the whole panel while `work` ran: the `error` of a stream that nobody listens to,
 * or a promise that failed with nobody waiting for it. Whatever the work itself throws comes back too.
 */
export async function uncaughtDuring(
  work: () => Promise<unknown>,
): Promise<{ uncaught: unknown[]; thrown: unknown }> {
  const uncaught: unknown[] = [];
  const note = (error: unknown) => uncaught.push(error);
  process.on("uncaughtException", note);
  process.on("unhandledRejection", note);
  let thrown: unknown;
  try {
    await work().catch((error: unknown) => {
      thrown = error;
    });
    await sleep(LATE_MS);
  } finally {
    process.off("uncaughtException", note);
    process.off("unhandledRejection", note);
  }
  return { uncaught, thrown };
}

/** When a disk runs out of room for a file: as it is opened, half-way through it, or as it is closed. */
export const fullDiskMoments = ["opening", "half-way", "closing"] as const;
export type FullDiskMoment = (typeof fullDiskMoments)[number];

export const diskFull = (): NodeJS.ErrnoException =>
  Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });

type NodeFs = typeof import("node:fs");

/** A real file, on a disk that runs out of room at that moment. What was written by then is there. */
export function writeStreamOnFullDisk(
  fs: NodeFs,
  [path, options]: Parameters<NodeFs["createWriteStream"]>,
  moment: FullDiskMoment,
): ReturnType<NodeFs["createWriteStream"]> {
  const disk = {
    open: (
      ...[file, flags, mode, done]: [string, string, number, (error: Error | null, fd?: number) => void]
    ) => (moment === "opening" ? setImmediate(done, diskFull()) : fs.open(file, flags, mode, done)),
    write: (
      ...[fd, chunk, from, length, at, done]: [
        number,
        Buffer,
        number,
        number,
        number | null,
        (error: Error | null, written?: number, chunk?: Buffer) => void,
      ]
    ) =>
      moment === "half-way"
        ? fs.write(fd, chunk, from, Math.ceil(length / 2), at, () => done(diskFull()))
        : fs.write(fd, chunk, from, length, at, done),
    close: (fd: number, done: (error?: Error | null) => void) =>
      fs.close(fd, (error) => done(moment === "closing" ? diskFull() : error)),
  };
  return fs.createWriteStream(path, { ...(typeof options === "object" ? options : {}), fs: disk } as never);
}
