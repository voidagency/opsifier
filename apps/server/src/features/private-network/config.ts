import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIP, isIPv6 } from "node:net";
import { join } from "node:path";
import type { AppDeps } from "../../core/context";
import type { LinkNetwork } from "../../core/link/protocol";
import { projectNetworkName } from "../services/compile/names";
import type { NetworkIdentity } from "./identity";
import { CONFIG_FILES } from "./programs";

/** Often enough for a server behind NAT to stay within reach of the others. */
const KEEPALIVE_SECONDS = 25;

const rootFolder = (deps: Pick<AppDeps, "config">): string => join(deps.config.dataDir, "private-network");
export const configFolder = (deps: Pick<AppDeps, "config">): string => join(rootFolder(deps), "config");
/** The gateway's own: nothing here reads what it leaves in it. */
export const metFolder = (deps: Pick<AppDeps, "config">): string => join(rootFolder(deps), "met");

/** Finds the address behind a name. Replaced in tests. */
export type FindAddress = (host: string) => Promise<string | null>;

export const findAddress: FindAddress = async (host) => {
  if (isIP(host) !== 0) {
    return host;
  }
  const found = await lookup(host, { family: 4 }).catch(() => null);
  return found?.address ?? null;
};

/** WireGuard's own file: this server's key and port, then who it talks to and what it reaches there. */
async function tunnelFile(
  network: LinkNetwork,
  identity: NetworkIdentity,
  find: FindAddress,
): Promise<string> {
  const lines = ["[Interface]", `PrivateKey = ${identity.privateKey}`, `ListenPort = ${network.port}`];
  for (const { key, address, endpoint, services } of network.peers) {
    // One whose name leads nowhere for now can still come by itself.
    const at = endpoint === null ? null : await find(endpoint.host);
    lines.push(
      "",
      "[Peer]",
      `PublicKey = ${key}`,
      `AllowedIPs = ${[address, ...services].map((one) => `${one}/32`).join(", ")}`,
      ...(at === null || endpoint === null
        ? []
        : [`Endpoint = ${isIPv6(at) ? `[${at}]` : at}:${endpoint.port}`]),
      `PersistentKeepalive = ${KEEPALIVE_SECONDS}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Each service goes by its name on the network of its project, which Docker takes as `name.network`. The
 * gateway is on several, and the name alone could be another project's: a copy goes by those of its source.
 */
const exportsFile = ({ exports }: LinkNetwork): string =>
  exports
    .map(({ project, address, host, callers }) =>
      [address, `${host}.${projectNetworkName(project)}`, ...callers].join(" "),
    )
    .map((line) => `${line}\n`)
    .join("");

/**
 * Leaves the gateway what it needs to go on by itself. Each file is put in place whole, and the one it
 * looks at comes last. True when something changed.
 */
export async function writeConfig(
  deps: Pick<AppDeps, "config">,
  network: LinkNetwork,
  identity: NetworkIdentity,
  find: FindAddress = findAddress,
): Promise<boolean> {
  const folder = configFolder(deps);
  const files: Array<[string, string]> = [
    [CONFIG_FILES.tunnel, await tunnelFile(network, identity, find)],
    [CONFIG_FILES.address, `${network.address}\n`],
    [CONFIG_FILES.exports, exportsFile(network)],
  ];
  const version = createHash("sha256").update(JSON.stringify(files)).digest("hex");
  for (const made of [rootFolder(deps), folder, metFolder(deps)]) {
    await mkdir(made, { recursive: true, mode: 0o700 });
    await chmod(made, 0o700);
  }
  const held = await readFile(join(folder, CONFIG_FILES.version), "utf8").catch(() => "");
  if (held.trim() === version) {
    return false;
  }
  for (const [name, content] of [...files, [CONFIG_FILES.version, `${version}\n`] as const]) {
    const temporary = join(folder, `.${name}.new`);
    await rm(temporary, { force: true });
    await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
    await rename(temporary, join(folder, name));
  }
  return true;
}

/** The key doesn't outlive what it was for. */
export const removeConfig = (deps: Pick<AppDeps, "config">): Promise<void> =>
  rm(rootFolder(deps), { recursive: true, force: true });
