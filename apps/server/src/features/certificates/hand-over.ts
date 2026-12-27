import { X509Certificate } from "node:crypto";
import type { AppDeps } from "../../core/context";
import type { LinkCertificate } from "../../core/link/protocol";
import { enqueueProxyRestart } from "../server/proxy";
import { type HeldCertificate, listHeld, takeOut } from "./acme";
import { keepHanded, keyOfHanded, listHanded, sameNames, writeHanded } from "./handed";
import { listImported, unsealKey } from "./imported";
import { readCertificate } from "./read";
import { covers, inTurn } from "./service";

/** A certificate this server's proxy can serve at this moment, wherever it has it from. */
interface InHand extends LinkCertificate {
  names: string[];
  notAfter: number;
}

const decoded = (text: string | undefined): string => Buffer.from(text ?? "", "base64").toString("utf8");

/** What the proxy asked for by itself. One that can't be read is left out: it is no use to anybody. */
function ofItsOwn({ domain, sans, stored }: HeldCertificate): (InHand & { notBefore: number }) | null {
  try {
    const chain = decoded(stored.certificate);
    const read = new X509Certificate(chain);
    return {
      names: [domain, ...sans],
      chain,
      key: decoded(stored.key),
      notBefore: Date.parse(read.validFrom),
      notAfter: Date.parse(read.validTo),
    };
  } catch {
    return null;
  }
}

async function inHand(deps: AppDeps): Promise<InHand[]> {
  const now = deps.now();
  const own = (await listHeld(deps)).flatMap((held) => ofItsOwn(held) ?? []);
  const given = [
    ...listImported(deps.db).map((row) => ({ ...row, key: unsealKey(deps, row) })),
    ...listHanded(deps.db).map((row) => ({ ...row, key: keyOfHanded(deps, row) })),
  ].flatMap(({ names, chain, key, notBefore, notAfter }) =>
    key === null ? [] : [{ names, chain, key, notBefore: notBefore.getTime(), notAfter: notAfter.getTime() }],
  );
  return [...own, ...given].filter(({ notBefore, notAfter }) => notBefore <= now && notAfter > now);
}

/**
 * The certificates to hand over with these hosts: for each, the one that lasts longest. None goes along
 * that also stands for a name the other server has nothing to do with, a wildcard's included: `theirs` are
 * all those it answers on.
 */
export async function giveCertificates(
  deps: AppDeps,
  hosts: readonly string[],
  theirs: ReadonlySet<string>,
): Promise<LinkCertificate[]> {
  const known = (await inHand(deps))
    .filter(({ names }) => names.every((name) => theirs.has(name)))
    .sort((a, b) => b.notAfter - a.notAfter);
  const chosen = new Set(hosts.flatMap((host) => known.find(({ names }) => names.includes(host)) ?? []));
  return [...chosen].map(({ chain, key }) => ({ chain, key }));
}

/** Those among what another server gave that only stand for these names, and that can be used. */
export function onlyFor(
  given: readonly LinkCertificate[],
  names: ReadonlySet<string>,
  now: number,
): LinkCertificate[] {
  return given.filter(({ chain, key }) => {
    try {
      return readCertificate({ certificate: chain, key }, now).names.every((name) => names.has(name));
    } catch {
      return false;
    }
  });
}

/**
 * Has this server's proxy serve certificates another one asked for. Nothing is kept of one that adds
 * nothing to what is here.
 */
export async function takeCertificates(deps: AppDeps, given: readonly LinkCertificate[]): Promise<void> {
  const now = deps.now();
  const read = given.map(({ chain, key }) => readCertificate({ certificate: chain, key }, now));
  await inTurn(deps, async () => {
    const here = await inHand(deps);
    const imported = listImported(deps.db).filter(({ notAfter }) => notAfter.getTime() > now);
    const taken = read.filter(
      ({ names, notAfter }) =>
        !here.some((one) => sameNames(one.names, names) && one.notAfter >= notAfter.getTime()) &&
        // What an administrator brought is what they want served.
        !names.every((name) => imported.some((row) => covers(row.names, name))),
    );
    if (taken.length === 0) {
      return;
    }
    for (const one of taken) {
      keepHanded(deps, one);
    }
    await writeHanded(deps);
    // Between two for the same names the proxy serves either, were it one that has ended.
    const ended = await takeOut(deps, (held) =>
      held.filter((one) => {
        const own = ofItsOwn(one);
        return own !== null && own.notAfter <= now && taken.some(({ names }) => sameNames(names, own.names));
      }),
    );
    if (ended.length > 0) {
      enqueueProxyRestart(deps, undefined, "letting go of certificates that have ended");
    }
  });
}
