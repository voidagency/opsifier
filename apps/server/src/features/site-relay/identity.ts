import { createHash } from "node:crypto";
import type { AppDeps } from "../../core/context";
import { getSetting, putSetting } from "../system/repo";
import { type KeyAndCertificate, selfSigned } from "./certificate";

const IDENTITY_SETTING = "site_relay_identity";
const KEY_CONTEXT = "site-relay-key";
const PANEL_NAME = "panel.relay.internal";

/**
 * What the panel's proxy asks a node's for when it brings visitors, which tells them from people who came
 * by themselves. It is on no DNS server: the panel knows where the node is.
 */
export const relayName = (nodeId: string): string =>
  `node-${createHash("sha256").update(nodeId).digest("hex").slice(0, 32)}.relay.internal`;

interface StoredIdentity {
  name: string;
  certificate: string;
  sealedKey: string;
}

/** What this server's proxy shows at the other end, made the first time it is needed. */
export function relayIdentity(
  deps: Pick<AppDeps, "config" | "db" | "secrets" | "now">,
): KeyAndCertificate & { name: string } {
  const { link } = deps.config;
  const name = link === null ? PANEL_NAME : relayName(link.nodeId);
  const stored = getSetting(deps.db, IDENTITY_SETTING) as Partial<StoredIdentity> | undefined;
  // A server that became a node, or a node of another panel, goes by another name.
  if (stored?.name === name && stored.certificate !== undefined && stored.sealedKey !== undefined) {
    const key = deps.secrets.unseal(stored.sealedKey, KEY_CONTEXT);
    return { name, certificate: stored.certificate, key };
  }
  const { key, certificate } = selfSigned(name);
  const made: StoredIdentity = { name, certificate, sealedKey: deps.secrets.seal(key, KEY_CONTEXT) };
  putSetting(deps.db, IDENTITY_SETTING, made, new Date(deps.now()));
  return { name, certificate, key };
}
