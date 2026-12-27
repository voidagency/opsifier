import { createHash, randomBytes, X509Certificate } from "node:crypto";
import type {
  Certificate,
  CertificateCheck,
  CertificateState,
  ImportCertificateRequest,
} from "@opsifier/contract";
import type { ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { conflict, notFound } from "../../core/errors";
import { enqueueProxyRestart, PROXY_RESTART } from "../server/proxy";
import { type HeldCertificate, listHeld, takeOut } from "./acme";
import { dropHanded, HANDED_RESOLVER, type HandedRow, keyOfHanded, listHanded, writeHanded } from "./handed";
import {
  changeImported,
  IMPORTED_RESOLVER,
  type ImportedRow,
  listImported,
  sealKey,
  unsealKey,
} from "./imported";
import { assertProxyReads } from "./proxy-reading";
import { IMPORT_ENDS_SOON_MS, issuerOf, type ReadCertificate, readCertificate } from "./read";

/** By then, one that renews itself has had time to, and has not. */
const EXPIRING_SOON_MS = 14 * 24 * 3600 * 1000;

const idOf = ({ resolver, domain }: HeldCertificate) =>
  createHash("sha256").update(`${resolver}\0${domain}`).digest("hex").slice(0, 32);

function stateOf(notAfter: Date | null, now: number, soonMs: number): CertificateState {
  if (notAfter === null) {
    return "unreadable";
  }
  const left = notAfter.getTime() - now;
  if (left <= 0) {
    return "expired";
  }
  return left <= soonMs ? "expiring" : "valid";
}

function describeHeld(held: HeldCertificate, now: number): Certificate {
  let issuer: string | null = null;
  let notBefore: Date | null = null;
  let notAfter: Date | null = null;
  try {
    const pem = Buffer.from(held.stored.certificate ?? "", "base64");
    const certificate = new X509Certificate(pem);
    issuer = issuerOf(certificate);
    notBefore = new Date(certificate.validFrom);
    notAfter = new Date(certificate.validTo);
  } catch {
    notAfter = null;
  }
  return {
    id: idOf(held),
    domain: held.domain,
    sans: held.sans,
    resolver: held.resolver,
    issuer,
    notBefore: notBefore?.toISOString() ?? null,
    notAfter: notAfter?.toISOString() ?? null,
    state: stateOf(notAfter, now, EXPIRING_SOON_MS),
    imported: false,
    handed: false,
  };
}

const mainNameOf = ({ names }: Pick<ImportedRow, "names">): string => names[0] ?? "";

function describeImported(deps: AppDeps, row: ImportedRow, now: number): Certificate {
  return {
    id: row.id,
    domain: mainNameOf(row),
    sans: row.names.slice(1),
    resolver: IMPORTED_RESOLVER,
    issuer: issuerOf(new X509Certificate(row.chain)),
    notBefore: row.notBefore.toISOString(),
    notAfter: row.notAfter.toISOString(),
    // The proxy was not given one whose key can't be read.
    state: unsealKey(deps, row) === null ? "unreadable" : stateOf(row.notAfter, now, IMPORT_ENDS_SOON_MS),
    imported: true,
    handed: false,
  };
}

function describeHanded(deps: AppDeps, row: HandedRow, now: number): Certificate {
  return {
    id: row.id,
    domain: mainNameOf(row),
    sans: row.names.slice(1),
    resolver: HANDED_RESOLVER,
    issuer: issuerOf(new X509Certificate(row.chain)),
    notBefore: row.notBefore.toISOString(),
    notAfter: row.notAfter.toISOString(),
    state: keyOfHanded(deps, row) === null ? "unreadable" : stateOf(row.notAfter, now, EXPIRING_SOON_MS),
    imported: false,
    handed: true,
  };
}

/** What the proxy really holds: its own store, and what it was given. A saved TLS option proves nothing. */
export async function listCertificates(deps: AppDeps): Promise<Certificate[]> {
  const now = deps.now();
  return [
    ...(await listHeld(deps)).map((held) => describeHeld(held, now)),
    ...listImported(deps.db).map((row) => describeImported(deps, row, now)),
    ...listHanded(deps.db).map((row) => describeHanded(deps, row, now)),
  ].sort((a, b) => a.domain.localeCompare(b.domain));
}

/** Whether one of these names is that one, or its parent's wildcard, which goes down one level. */
export const covers = (names: readonly string[], name: string): boolean =>
  names.includes(name) ||
  (!name.startsWith("*.") && names.includes(`*.${name.slice(name.indexOf(".") + 1)}`));

const isReplacedBy = (names: readonly string[], row: ImportedRow): boolean =>
  row.names.every((name) => covers(names, name));

const namesOf = ({ domain, sans }: HeldCertificate): string[] => [domain, ...sans];

/**
 * The proxy's own that have a name of an imported one. Which of two certificates it serves for a name is
 * not ours to say, so they give way whole: it asks again for the names they had besides.
 */
const givingWay = (names: readonly string[], held: readonly HeldCertificate[]): HeldCertificate[] =>
  held.filter((one) => namesOf(one).some((name) => covers(names, name)));

/** What was pasted, once it is sure that the proxy can use it. */
async function readUsable(
  deps: AppDeps,
  request: ImportCertificateRequest,
  now: number,
): Promise<ReadCertificate> {
  const read = readCertificate(request, now);
  await assertProxyReads(deps, read);
  return read;
}

/** What was read, and what importing it would do. Changes nothing. */
export async function checkCertificate(
  deps: AppDeps,
  request: ImportCertificateRequest,
): Promise<CertificateCheck> {
  const now = deps.now();
  const { names, issuer, notBefore, notAfter, warnings } = await readUsable(deps, request, now);
  const summaryOf = ({ id, domain, sans, notAfter: end }: Certificate) => ({
    id,
    domain,
    sans,
    notAfter: end,
  });
  const imported = listImported(deps.db);
  const takesOver = givingWay(names, await listHeld(deps)).map((held) => ({
    ...summaryOf(describeHeld(held, now)),
    left: namesOf(held).filter((name) => !covers(names, name)),
  }));
  return {
    names,
    issuer,
    notBefore: notBefore.toISOString(),
    notAfter: notAfter.toISOString(),
    warnings,
    replaces: imported
      .filter((row) => isReplacedBy(names, row))
      .map((row) => summaryOf(describeImported(deps, row, now))),
    overlaps: imported
      .filter((row) => !isReplacedBy(names, row))
      .map((row) => ({
        ...summaryOf(describeImported(deps, row, now)),
        common: row.names.filter((name) => covers(names, name)),
      }))
      .filter(({ common }) => common.length > 0),
    takesOver,
    restartsProxy: takesOver.length > 0,
  };
}

/** One change at a time, so that the database, the proxy's folder and its store end up saying the same. */
const changes = new WeakMap<AppDeps, Promise<unknown>>();

export function inTurn<T>(deps: AppDeps, change: () => Promise<T>): Promise<T> {
  const next = (changes.get(deps) ?? Promise.resolve()).then(change);
  changes.set(
    deps,
    next.catch(() => undefined),
  );
  return next;
}

function toRow(deps: AppDeps, read: ReadCertificate, actorEmail: string | undefined): ImportedRow {
  const id = randomBytes(16).toString("hex");
  return {
    id,
    chain: read.chain,
    sealedKey: sealKey(deps, id, read.key),
    names: read.names,
    notBefore: read.notBefore,
    notAfter: read.notAfter,
    createdAt: new Date(deps.now()),
    createdBy: actorEmail ?? null,
  };
}

/** The proxy reads what it is given by itself. It only restarts when it has to forget one of its own. */
export async function importCertificate(
  deps: AppDeps,
  request: ImportCertificateRequest,
  actorEmail: string | undefined,
): Promise<{ certificate: Certificate; restart: ActionRow | null }> {
  const row = toRow(deps, await readUsable(deps, request, deps.now()), actorEmail);
  const domain = mainNameOf(row);
  return inTurn(deps, async () => {
    if (givingWay(row.names, await listHeld(deps)).length > 0) {
      deps.actions.assertCanEnqueue(PROXY_RESTART);
    }
    const replaced = listImported(deps.db).filter((earlier) => isReplacedBy(row.names, earlier));
    const taken = await changeImported(deps, { add: row, remove: replaced }, () =>
      takeOut(deps, (held) => givingWay(row.names, held)),
    );
    const handed = listHanded(deps.db).filter(({ names }) => names.some((name) => covers(row.names, name)));
    if (handed.length > 0) {
      dropHanded(deps.db, handed);
      await writeHanded(deps);
    }
    deps.actions.record({
      type: "proxy.certificate",
      title: `Import the certificate of ${domain}`,
      actorEmail,
    });
    return {
      certificate: describeImported(deps, row, deps.now()),
      restart:
        taken.length === 0
          ? null
          : enqueueProxyRestart(deps, actorEmail, `importing the certificate of ${domain}`),
    };
  });
}

function assertConfirmed(confirm: string, domain: string): void {
  if (confirm !== domain) {
    throw conflict("confirmation_mismatch", "Type the certificate's exact domain to confirm.", {
      confirm: "Does not match the domain",
    });
  }
}

/**
 * Traefik only reads its own store when it starts, so taking a certificate out of it needs a restart. An
 * imported one goes without: the names it had are asked for again like any other.
 */
export async function deleteCertificate(
  deps: AppDeps,
  id: string,
  confirm: string,
  actorEmail: string | undefined,
): Promise<ActionRow> {
  const recordRemoval = (domain: string) =>
    deps.actions.record({
      type: "proxy.certificate",
      title: `Remove the certificate of ${domain}`,
      actorEmail,
    });
  return inTurn(deps, async () => {
    const imported = listImported(deps.db).find((row) => row.id === id);
    if (imported !== undefined) {
      assertConfirmed(confirm, mainNameOf(imported));
      await changeImported(deps, { remove: [imported] }, async () => undefined);
      return recordRemoval(mainNameOf(imported));
    }
    const handed = listHanded(deps.db).find((row) => row.id === id);
    if (handed !== undefined) {
      assertConfirmed(confirm, mainNameOf(handed));
      dropHanded(deps.db, [handed]);
      await writeHanded(deps);
      return recordRemoval(mainNameOf(handed));
    }
    deps.actions.assertCanEnqueue(PROXY_RESTART);
    const [removed] = await takeOut(deps, (held) => {
      const found = held.find((one) => idOf(one) === id);
      if (found === undefined) {
        throw notFound("This certificate does not exist.");
      }
      assertConfirmed(confirm, found.domain);
      return [found];
    });
    const { domain } = removed as HeldCertificate;
    recordRemoval(domain);
    return enqueueProxyRestart(deps, actorEmail, `removing the certificate of ${domain}`);
  });
}
