import { randomBytes } from "node:crypto";
import { asc, eq, inArray } from "drizzle-orm";
import type { AppDeps } from "../../core/context";
import type { DbHandle } from "../../core/db";
import { handedCertificates } from "../../core/db/schema";
import { HANDED_CERTIFICATES_FILE } from "../../core/proxy";
import type { ReadCertificate } from "./read";

export type HandedRow = typeof handedCertificates.$inferSelect;

/** Stands where the others have the name of the resolver that asked for them. */
export const HANDED_RESOLVER = "handed";

const keyContext = (id: string): string => `handed-certificate-key:${id}`;

/** Null when it can't be read, as after the server's own key was replaced: the proxy then goes without. */
export function keyOfHanded(deps: Pick<AppDeps, "secrets">, row: HandedRow): string | null {
  try {
    return deps.secrets.unseal(row.sealedKey, keyContext(row.id));
  } catch {
    return null;
  }
}

export const listHanded = (db: DbHandle): HandedRow[] =>
  db
    .select()
    .from(handedCertificates)
    .orderBy(asc(handedCertificates.takenAt), asc(handedCertificates.id))
    .all();

/** The same names, in whichever order each has them. */
export const sameNames = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((name) => b.includes(name));

/** Keeps one, in place of any other for the same names. */
export function keepHanded(deps: Pick<AppDeps, "db" | "secrets" | "now">, read: ReadCertificate): void {
  const id = randomBytes(16).toString("hex");
  const replaced = listHanded(deps.db).filter(({ names }) => sameNames(names, read.names));
  deps.db.transaction((tx) => {
    dropHanded(tx, replaced);
    tx.insert(handedCertificates)
      .values({
        id,
        chain: read.chain,
        sealedKey: deps.secrets.seal(read.key, keyContext(id)),
        names: read.names,
        notBefore: read.notBefore,
        notAfter: read.notAfter,
        takenAt: new Date(deps.now()),
        askedAt: null,
      })
      .run();
  });
}

export function dropHanded(db: DbHandle, rows: readonly Pick<HandedRow, "id">[]): void {
  if (rows.length > 0) {
    db.delete(handedCertificates)
      .where(
        inArray(
          handedCertificates.id,
          rows.map(({ id }) => id),
        ),
      )
      .run();
  }
}

export function noteAsked(db: DbHandle, { id }: Pick<HandedRow, "id">, at: Date): void {
  db.update(handedCertificates).set({ askedAt: at }).where(eq(handedCertificates.id, id)).run();
}

/** Gives the proxy those on record. It reads its folder on its own: there is nothing to restart. */
export async function writeHanded(deps: AppDeps): Promise<void> {
  const certificates = listHanded(deps.db).flatMap((row) => {
    const keyFile = keyOfHanded(deps, row);
    if (keyFile === null) {
      deps.logger.error({ certificate: row.id }, "The private key of a handed certificate can't be read");
      return [];
    }
    return [{ certFile: row.chain, keyFile }];
  });
  if (certificates.length === 0) {
    await deps.proxy.removeOwnFile(HANDED_CERTIFICATES_FILE);
  } else {
    await deps.proxy.writeOwnFile(HANDED_CERTIFICATES_FILE, { tls: { certificates } });
  }
}
