import { asc, inArray } from "drizzle-orm";
import type { AppDeps } from "../../core/context";
import type { DbHandle } from "../../core/db";
import { importedCertificates } from "../../core/db/schema";
import { AppError } from "../../core/errors";
import { CERTIFICATES_FILE } from "../../core/proxy";

export type ImportedRow = typeof importedCertificates.$inferSelect;

/** Stands where the others have the name of the resolver that asked for them. */
export const IMPORTED_RESOLVER = "imported";

const keyContext = (id: string): string => `imported-certificate-key:${id}`;

export const sealKey = (deps: Pick<AppDeps, "secrets">, id: string, key: string): string =>
  deps.secrets.seal(key, keyContext(id));

/** Null when it can't be read, as after the server's own key was replaced: the proxy then goes without. */
export function unsealKey(deps: Pick<AppDeps, "secrets">, row: ImportedRow): string | null {
  try {
    return deps.secrets.unseal(row.sealedKey, keyContext(row.id));
  } catch {
    return null;
  }
}

export const listImported = (db: DbHandle): ImportedRow[] =>
  db
    .select()
    .from(importedCertificates)
    .orderBy(asc(importedCertificates.createdAt), asc(importedCertificates.id))
    .all();

/**
 * Gives the proxy the certificates on record, in the text itself: it reads its folder on its own, so
 * there is nothing to restart. Without any, it has no such file.
 */
export async function writeImported(deps: AppDeps): Promise<void> {
  const certificates = listImported(deps.db).flatMap((row) => {
    const keyFile = unsealKey(deps, row);
    if (keyFile === null) {
      deps.logger.error({ certificate: row.id }, "The private key of an imported certificate can't be read");
      return [];
    }
    return [{ certFile: row.chain, keyFile }];
  });
  if (certificates.length === 0) {
    await deps.proxy.removeOwnFile(CERTIFICATES_FILE);
  } else {
    await deps.proxy.writeOwnFile(CERTIFICATES_FILE, { tls: { certificates } });
  }
}

export interface ImportedChange {
  add?: ImportedRow;
  remove: readonly ImportedRow[];
}

function record(db: DbHandle, { add, remove }: ImportedChange): void {
  if (remove.length > 0) {
    const ids = remove.map(({ id }) => id);
    db.delete(importedCertificates).where(inArray(importedCertificates.id, ids)).run();
  }
  if (add !== undefined) {
    db.insert(importedCertificates).values(add).run();
  }
}

/**
 * Changes what is on record, what the proxy has of it, and whatever has to go along. Should any of it
 * fail, all is put back as it was.
 */
export async function changeImported<T>(
  deps: AppDeps,
  change: ImportedChange,
  along: () => Promise<T>,
): Promise<T> {
  const before = listImported(deps.db);
  deps.db.transaction((tx) => record(tx, change));
  try {
    await writeImported(deps);
    return await along();
  } catch (error) {
    deps.logger.error({ err: error }, "Could not change the certificates the proxy is given");
    deps.db.transaction((tx) => {
      tx.delete(importedCertificates).run();
      for (const row of before) {
        tx.insert(importedCertificates).values(row).run();
      }
    });
    await writeImported(deps).catch((failure: unknown) => {
      deps.logger.error({ err: failure }, "Could not put back the certificates the proxy is given");
    });
    throw new AppError(
      500,
      "certificate_not_applied",
      "The proxy's files could not be written, so nothing changed. Check the server's disk, then try again.",
    );
  }
}
