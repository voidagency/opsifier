import { MAIN_NODE } from "@opsifier/contract";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import {
  LINK_PREFIX,
  type LinkCertificate,
  linkCertificates,
  linkMissingCertificates,
  MAX_HANDED_CERTIFICATES,
} from "../../core/link/protocol";
import { giveCertificates, onlyFor, takeCertificates } from "../certificates/hand-over";
import { withoutCertificate } from "../domains/service";
import { nodesOf } from "../nodes/manager";
import { findNodeByName } from "../nodes/repo";
import { answeredNames } from "./names";

/** The proxy of the other server may have a lot to read first. */
const TIMEOUT_MS = 30_000;

/** Every name something on that server answers on. */
function namesOn(deps: AppDeps, server: string): Set<string> {
  const node = server === MAIN_NODE ? null : server;
  const answered = [...answeredNames(deps.db)];
  return new Set(answered.flatMap(([name, { by }]) => (by.some((one) => one.node === node) ? [name] : [])));
}

function linkTo(deps: AppDeps, server: string) {
  const node = findNodeByName(deps.db, server);
  if (node === undefined) {
    throw new Error(`${server} is no longer a server of this panel.`);
  }
  return nodesOf(deps).reach(node).client;
}

async function given(
  deps: AppDeps,
  from: string,
  hosts: readonly string[],
  theirs: ReadonlySet<string>,
): Promise<LinkCertificate[]> {
  if (from === MAIN_NODE) {
    return giveCertificates(deps, hosts, theirs);
  }
  const { certificates } = await linkTo(deps, from).json(linkCertificates, {
    method: "POST",
    path: `${LINK_PREFIX}/certificates/give`,
    body: { hosts },
    timeoutMs: TIMEOUT_MS,
  });
  return onlyFor(certificates, theirs, deps.now());
}

/**
 * Hands one server the certificates another has for hosts that are about to lead to it, so that it has them
 * before its first visitor. Answers with the hosts it has none for all the same: it asks for theirs itself,
 * once they lead there. A server only gets what stands for its own sites and for nothing else.
 */
export async function handOver(
  deps: AppDeps,
  hosts: readonly string[],
  { from, to }: { from: string; to: string },
): Promise<string[]> {
  const theirs = namesOn(deps, to === MAIN_NODE ? from : to);
  const missing: string[] = [];
  for (let at = 0; at < hosts.length; at += MAX_HANDED_CERTIFICATES) {
    const some = hosts.slice(at, at + MAX_HANDED_CERTIFICATES);
    const certificates = await given(deps, from, some, theirs);
    if (to === MAIN_NODE) {
      await takeCertificates(deps, certificates);
      missing.push(...(await withoutCertificate(deps, some)));
    } else {
      const answer = await linkTo(deps, to).json(linkMissingCertificates, {
        method: "POST",
        path: `${LINK_PREFIX}/certificates/take`,
        body: { hosts: some, certificates },
        timeoutMs: TIMEOUT_MS,
      });
      missing.push(...answer.hosts);
    }
  }
  return missing;
}

/** The same for a change that goes ahead either way: a certificate can still be asked for afterwards. */
export async function handOverIfAny(
  deps: AppDeps,
  ctx: ActionContext,
  hosts: readonly string[],
  way: { from: string; to: string },
): Promise<void> {
  if (hosts.length === 0 || way.from === way.to) {
    return;
  }
  ctx.phase("dns-certificates");
  const named = way.to === MAIN_NODE ? "This panel's server" : way.to;
  try {
    const missing = await handOver(deps, hosts, way);
    ctx.log(
      missing.length === 0
        ? `${named} has a certificate for ${hosts.join(", ")} already.`
        : `${named} has no certificate yet for ${missing.join(", ")}: it asks for one once the name leads there.`,
    );
  } catch (error) {
    ctx.log(
      `The certificate of ${hosts.join(", ")} could not be handed over (${error instanceof Error ? error.message : String(error)}). ${named} asks for one once the name leads there.`,
    );
  }
}
