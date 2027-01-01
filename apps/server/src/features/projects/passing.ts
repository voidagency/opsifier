import type { DbHandle } from "../../core/db";
import { isSandbox } from "../sandboxes/repo";
import { isSeriesCopy } from "../series/repo";

/**
 * Whether a project is one that the panel made for a while and that goes by itself: a sandbox, or a copy that a series
 * tries something on. Whoever works there sees for themselves how it does, and nobody else waits to hear.
 */
export const isPassing = (db: DbHandle, projectName: string): boolean =>
  isSandbox(db, projectName) || isSeriesCopy(db, projectName);
