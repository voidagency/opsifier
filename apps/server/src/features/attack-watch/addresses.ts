import { BlockList, isIP } from "node:net";
import type { KnownAddress } from "@opsifier/contract";
import { gt } from "drizzle-orm";
import type { AppDeps } from "../../core/context";
import { sessions } from "../../core/db/schema";
import { getTrustedProxies } from "../server/proxy";
import { readProtection } from "../server-purpose/repo";

/** Addresses and ranges written as people write them. What is neither is left out. */
export function listOf(entries: readonly string[]): BlockList {
  const list = new BlockList();
  for (const entry of entries) {
    const [address = "", bits] = entry.split("/");
    const family = isIP(address);
    if (family === 0) {
      continue;
    }
    const type = family === 4 ? "ipv4" : "ipv6";
    if (bits === undefined) {
      list.addAddress(address, type);
    } else if (/^\d{1,3}$/.test(bits) && Number(bits) <= (family === 4 ? 32 : 128)) {
      list.addSubnet(address, Number(bits), type);
    }
  }
  return list;
}

export const isIn = (list: BlockList, address: string): boolean => {
  const family = isIP(address);
  return family !== 0 && list.check(address, family === 4 ? "ipv4" : "ipv6");
};

/** The proxies in front of this server's own, whose word on who is behind them it takes. */
export const trustedByProxy = (deps: AppDeps): BlockList => listOf(getTrustedProxies(deps).entries);

const INSIDE = listOf([
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "::1",
  "fc00::/7",
  "fe80::/10",
]);

/** Tells why blocking an address could keep out somebody who is welcome, or null. */
export function knownAddresses(deps: Pick<AppDeps, "db" | "now">): (address: string) => KnownAddress | null {
  const { db } = deps;
  const signedIn = new Set(
    db
      .select({ ip: sessions.ip })
      .from(sessions)
      .where(gt(sessions.expiresAt, new Date(deps.now())))
      .all()
      .map(({ ip }) => ip),
  );
  const exempt = listOf(
    readProtection(db).allowlist.flatMap(({ kind, value }) => (kind === "ip" ? [value] : [])),
  );
  return (address) => {
    if (signedIn.has(address)) {
      return "signed_in";
    }
    if (isIn(exempt, address)) {
      return "exempt";
    }
    return isIn(INSIDE, address) ? "private" : null;
  };
}
