import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NodeProblemCode } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { LINK_SOCKET, LINK_USER } from "../../core/link";
import { inheritedEnv } from "../service-tabs/source/build/environment";
import { generateSshKeyPair } from "../service-tabs/source/build/ssh-key";
import { getSetting, putSetting } from "../system/repo";

const KEY_SETTING = "nodes_ssh_key";
const KEY_CONTEXT = "nodes-ssh-key";
const CONNECT_TIMEOUT_S = 10;

interface StoredKey {
  publicKey: string;
  sealed: string;
}

const storedKey = (deps: Pick<AppDeps, "db">): StoredKey | undefined =>
  getSetting(deps.db, KEY_SETTING) as StoredKey | undefined;

/** The one key this panel signs in to its nodes with, made the first time one is added. */
export function panelPublicKey(deps: Pick<AppDeps, "db" | "secrets" | "now">): string {
  const existing = storedKey(deps);
  if (existing !== undefined) {
    return existing.publicKey;
  }
  const { publicKey, privateKey } = generateSshKeyPair("opsifier-panel");
  const stored: StoredKey = { publicKey, sealed: deps.secrets.seal(privateKey, KEY_CONTEXT) };
  putSetting(deps.db, KEY_SETTING, stored, new Date(deps.now()));
  return publicKey;
}

/** Where the panel's end of a node's tunnel is. Kept short: a socket's path has little room. */
export const localSocket = (deps: Pick<AppDeps, "config">, nodeId: string): string =>
  join(deps.config.dataDir, "links", `${nodeId}.sock`);

/**
 * What a node lets the panel's key do: open the engine's socket. No shell, no command, no other socket or
 * port, in either direction. The account it signs in to is held to the same by the server's own SSH settings.
 */
export const authorizedKeyLine = (publicKey: string, socket: string): string =>
  `restrict,port-forwarding,permitopen="[${socket}]:*",permitlisten="127.0.0.1:1",command="/bin/false" ${publicKey}`;

export interface TunnelFiles {
  args: string[];
  env: Record<string, string>;
  /** Takes the private key off the disk. ssh has no more use for it once it is signed in. */
  forget(): void;
}

/**
 * What one `ssh` needs to open the tunnel to a node: a command line that trusts the identities the node
 * gave when it was added and nothing else, and the panel's key in a file only for as long as it is read.
 */
export function prepareTunnel(
  deps: Pick<AppDeps, "db" | "secrets" | "config">,
  node: { id: string; hostKeys: readonly string[] },
  address: string,
  port: number,
): TunnelFiles {
  const stored = storedKey(deps);
  if (stored === undefined) {
    throw new Error("This panel has no key for its nodes yet.");
  }
  const { dataDir } = deps.config;
  const socket = localSocket(deps, node.id);
  mkdirSync(join(dataDir, "links"), { recursive: true, mode: 0o700 });
  mkdirSync(join(dataDir, "tmp"), { recursive: true, mode: 0o700 });
  rmSync(socket, { force: true });

  const dir = mkdtempSync(join(dataDir, "tmp", "link-"));
  const forget = () => rmSync(dir, { recursive: true, force: true });
  try {
    const key = join(dir, "key");
    const knownHosts = join(dir, "known_hosts");
    // The node goes by a name of its own rather than by its address, which can change under it.
    const alias = `node-${node.id}`;
    writeFileSync(key, deps.secrets.unseal(stored.sealed, KEY_CONTEXT), { mode: 0o600, flag: "wx" });
    writeFileSync(knownHosts, node.hostKeys.map((line) => `${alias} ${line}\n`).join(""), {
      mode: 0o600,
      flag: "wx",
    });
    const options = {
      BatchMode: "yes",
      IdentitiesOnly: "yes",
      PreferredAuthentications: "publickey",
      StrictHostKeyChecking: "yes",
      HostKeyAlias: alias,
      UserKnownHostsFile: `"${knownHosts}"`,
      GlobalKnownHostsFile: "/dev/null",
      UpdateHostKeys: "no",
      ExitOnForwardFailure: "yes",
      ConnectTimeout: String(CONNECT_TIMEOUT_S),
      ServerAliveInterval: "15",
      ServerAliveCountMax: "2",
      StreamLocalBindMask: "0177",
      StreamLocalBindUnlink: "yes",
    };
    return {
      args: [
        "-F",
        "/dev/null",
        "-N",
        "-T",
        "-i",
        key,
        ...Object.entries(options).flatMap(([name, value]) => ["-o", `${name}=${value}`]),
        "-L",
        `${socket}:${LINK_SOCKET}`,
        "-l",
        LINK_USER,
        "-p",
        String(port),
        "--",
        address,
      ],
      env: inheritedEnv(),
      forget,
    };
  } catch (error) {
    forget();
    throw error;
  }
}

const REASONS: ReadonlyArray<[RegExp, NodeProblemCode]> = [
  [
    /host key verification failed|host identification has changed|no .*host key is known/i,
    "identity_changed",
  ],
  [/permission denied|too many authentication failures/i, "key_refused"],
  [
    /connection (?:refused|timed out|reset|closed)|operation timed out|no route to host|network is unreachable|could not resolve|timeout, server|name or service not known|banner exchange/i,
    "no_answer",
  ],
];

/** Lines ssh prints that explain nothing to whoever reads why a node can't be reached. */
const NOISE = [/^\s*$/, /^@+$/, /^Warning: Permanently added/i, /^debug\d/];

/** Why `ssh` gave up, from what it printed. */
export function explainSsh(lines: readonly string[]): { code: NodeProblemCode; detail: string | null } {
  const said = lines.filter((line) => !NOISE.some((pattern) => pattern.test(line)));
  const text = said.join("\n");
  const code = REASONS.find(([pattern]) => pattern.test(text))?.[1] ?? "ssh_failed";
  const last = said.at(-1)?.trim().slice(0, 300);
  return { code, detail: last === undefined || last === "" ? null : last };
}
