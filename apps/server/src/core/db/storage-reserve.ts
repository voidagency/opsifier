import { randomFillSync } from "node:crypto";
import { closeSync, fsyncSync, openSync, renameSync, rmSync, statfsSync, writeSync } from "node:fs";
import { join } from "node:path";

const RESERVE_FILE = ".reserve";
const MIB = 1024 ** 2;
export const RESERVE_BYTES = 64 * MIB;

/** What a panel writes while it starts: its database's journal, its routes, its first Actions. */
const NEEDED_TO_START = 16 * MIB;
/** Kept aside only where it is a small part of what is free. */
const PLENTY = 1024 * MIB;

function freeBytes(dataDir: string): number {
  const { bavail, bsize } = statfsSync(dataDir);
  return bavail * bsize;
}

/**
 * Room the panel keeps aside on its own disk, for the day that disk is full. Without any, a panel can
 * neither open its database nor write its routes: it would not start again, nobody could sign in, and
 * the place from which to free some space would be the one thing missing.
 */
export function makeReserve(dataDir: string): boolean {
  const file = join(dataDir, RESERVE_FILE);
  try {
    if (freeBytes(dataDir) < PLENTY || hasReserve(dataDir)) {
      return false;
    }
    // Not zeros, which some file systems store as nothing at all.
    const chunk = randomFillSync(Buffer.alloc(MIB));
    const descriptor = openSync(`${file}.partial`, "w", 0o600);
    try {
      for (let written = 0; written < RESERVE_BYTES; written += MIB) {
        writeSync(descriptor, chunk);
      }
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    renameSync(`${file}.partial`, file);
    return true;
  } catch {
    // Doing without it is what a panel did before there was one.
    rmSync(`${file}.partial`, { force: true });
    return false;
  }
}

function hasReserve(dataDir: string): boolean {
  try {
    closeSync(openSync(join(dataDir, RESERVE_FILE), "r"));
    return true;
  } catch {
    return false;
  }
}

/** Gives the room back to the disk. True when there was some to give. */
export function giveUpReserve(dataDir: string): boolean {
  if (!hasReserve(dataDir)) {
    return false;
  }
  try {
    rmSync(join(dataDir, RESERVE_FILE));
    return true;
  } catch {
    return false;
  }
}

/** Before a panel starts, which it can't do on a full disk. */
export function giveUpReserveToStart(dataDir: string): boolean {
  try {
    return freeBytes(dataDir) < NEEDED_TO_START && giveUpReserve(dataDir);
  } catch {
    return false;
  }
}
