import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AppDeps } from "../../core/context";
import { writeFileAtomic } from "../../core/proxy";

export interface StoredCertificate {
  domain?: { main?: string; sans?: string[] };
  certificate?: string;
  key?: string;
  Store?: string;
}

type AcmeFile = Record<string, { Certificates?: StoredCertificate[] | null } & Record<string, unknown>>;

/** One of the certificates the proxy asked for by itself. */
export interface HeldCertificate {
  resolver: string;
  domain: string;
  sans: string[];
  stored: StoredCertificate;
}

const acmePath = (deps: AppDeps) => join(deps.config.dataDir, "traefik", "acme.json");

async function readAcme(deps: AppDeps): Promise<AcmeFile> {
  let text: string;
  try {
    text = await readFile(acmePath(deps), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw error;
  }
  if (text.trim() === "") {
    return {};
  }
  try {
    return JSON.parse(text) as AcmeFile;
  } catch {
    deps.logger.warn("The proxy's certificate store is not valid JSON");
    return {};
  }
}

const heldIn = (file: AcmeFile): HeldCertificate[] =>
  Object.entries(file).flatMap(([resolver, { Certificates }]) =>
    (Certificates ?? []).flatMap((stored) =>
      stored.domain?.main === undefined
        ? []
        : [{ resolver, domain: stored.domain.main, sans: stored.domain.sans ?? [], stored }],
    ),
  );

/** What the proxy asked for and holds, read from its own store. */
export const listHeld = async (deps: AppDeps): Promise<HeldCertificate[]> => heldIn(await readAcme(deps));

/**
 * Takes certificates out of the proxy's own store, and says which. Traefik only reads its store when it
 * starts, so it goes on serving them until it is restarted.
 */
export async function takeOut(
  deps: AppDeps,
  choose: (held: readonly HeldCertificate[]) => readonly HeldCertificate[],
): Promise<readonly HeldCertificate[]> {
  const file = await readAcme(deps);
  const chosen = choose(heldIn(file));
  if (chosen.length === 0) {
    return chosen;
  }
  const gone = new Set(chosen.map(({ stored }) => stored));
  for (const content of Object.values(file)) {
    if (content.Certificates) {
      content.Certificates = content.Certificates.filter((stored) => !gone.has(stored));
    }
  }
  // It holds private keys, and Traefik refuses one that others can read.
  await writeFileAtomic(acmePath(deps), JSON.stringify(file, null, 2), 0o600);
  return chosen;
}
