import { generateKeyPairSync } from "node:crypto";
import { MAIN_NODE } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { getSetting, putSetting } from "../system/repo";

const IDENTITY_SETTING = "private_network_identity";
const KEY_CONTEXT = "private-network-key";

interface StoredIdentity {
  /** Which server it was made for. */
  server: string;
  publicKey: string;
  sealedKey: string;
}

export interface NetworkIdentity {
  /** What the others know this server by. */
  publicKey: string;
  privateKey: string;
}

/** A key pair as WireGuard writes them: 32 bytes each, in base64. */
function newKeys(): NetworkIdentity {
  const { privateKey } = generateKeyPairSync("x25519");
  const { d, x } = privateKey.export({ format: "jwk" });
  if (d === undefined || x === undefined) {
    throw new Error("Node.js made a key without its two halves.");
  }
  const standard = (value: string) => Buffer.from(value, "base64url").toString("base64");
  return { publicKey: standard(x), privateKey: standard(d) };
}

/** This server's keys on the private network, made the first time they are needed. */
export function networkIdentity(deps: Pick<AppDeps, "config" | "db" | "secrets" | "now">): NetworkIdentity {
  const server = deps.config.link?.nodeId ?? MAIN_NODE;
  const stored = getSetting(deps.db, IDENTITY_SETTING) as Partial<StoredIdentity> | undefined;
  // A server that became a node, or a node of another panel, is somebody else to the others.
  if (stored?.server === server && stored.publicKey !== undefined && stored.sealedKey !== undefined) {
    return {
      publicKey: stored.publicKey,
      privateKey: deps.secrets.unseal(stored.sealedKey, KEY_CONTEXT),
    };
  }
  const made = newKeys();
  putSetting(
    deps.db,
    IDENTITY_SETTING,
    {
      server,
      publicKey: made.publicKey,
      sealedKey: deps.secrets.seal(made.privateKey, KEY_CONTEXT),
    } satisfies StoredIdentity,
    new Date(deps.now()),
  );
  return made;
}
