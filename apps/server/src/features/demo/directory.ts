import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError } from "../../core/config";
import { LOCK_FILE } from "../../core/db";

/** The file a demonstration leaves in its directory: the only kind of directory it ever empties. */
export const DEMO_MARKER = "opsifier-demo";

/**
 * A demonstration starts from nothing at every start, so it empties its data directory first. It
 * only ever empties one it made itself: a directory holding anything else is refused, so a wrong
 * OPSIFIER_DATA_DIR can never cost anyone a real panel. Runs with the directory's lock held, which
 * it keeps.
 */
export function prepareDemoDirectory(dataDir: string): void {
  const entries = readdirSync(dataDir).filter((name) => !name.startsWith(LOCK_FILE));
  if (entries.length > 0 && !entries.includes(DEMO_MARKER)) {
    throw new ConfigError(
      `OPSIFIER_DEMO empties its data directory at every start, and ${dataDir} holds files it did not make. Give the demonstration an empty directory of its own.`,
    );
  }
  for (const name of entries) {
    if (name !== DEMO_MARKER) {
      rmSync(join(dataDir, name), { recursive: true, force: true });
    }
  }
  writeFileSync(
    join(dataDir, DEMO_MARKER),
    "This directory belongs to an Opsifier demonstration, which empties it every time it starts.\n",
    { mode: 0o600 },
  );
}
