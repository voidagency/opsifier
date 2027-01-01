import type { AppDeps } from "../../core/context";
import { serversOf } from "./fit";

/** A disk past this is about to be full. What a program tries there is the first thing to go. */
const FULL_PERCENT = 95;
/** What was seen longer ago says nothing about now. */
const FRESH_MS = 3 * 60_000;

/** What was last seen of the disks of every server, and when. `main` is the panel's own. */
const seen = new WeakMap<AppDeps, { at: number; full: ReadonlySet<string> }>();

export interface SeenDisk {
  server: string;
  usedBytes: number;
  totalBytes: number;
}

/** Whoever looks at the disks of all servers says here what it saw. */
export function noteDisks(deps: AppDeps, disks: readonly SeenDisk[]): void {
  const full = disks.flatMap(({ server, usedBytes, totalBytes }) =>
    totalBytes > 0 && (usedBytes / totalBytes) * 100 >= FULL_PERCENT ? [server] : [],
  );
  seen.set(deps, { at: deps.now(), full: new Set(full) });
}

export function isOnFullServer(deps: AppDeps, projectName: string): boolean {
  const last = seen.get(deps);
  return (
    last !== undefined &&
    deps.now() - last.at <= FRESH_MS &&
    serversOf(deps, projectName).some(({ id }) => last.full.has(id ?? "main"))
  );
}
