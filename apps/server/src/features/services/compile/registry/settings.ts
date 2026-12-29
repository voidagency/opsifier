import { createHash } from "node:crypto";
import { REGISTRY_PORT } from "@opsifier/contract";
import { REQUEST_TIMEOUT_MS } from "../../../../core/config";
import { REGISTRY_DATA_PATH } from "../../../registry/spec";
import { compileRegistryPolicies, type OpenedImages } from "./access";

/** Where the registry reads what the panel writes for it. */
export const REGISTRY_SETTINGS_PATH = "/etc/zot";
export const CONFIG_FILE = "config.json";
export const PASSWORDS_FILE = "htpasswd";

/** The account the panel reads and deletes with. */
export const REGISTRY_PANEL_USER = "opsifier";
const CHECK_PREFIX = "opsifier-check";

/** Longer than any push should last: what was sent of an image is left alone until its last part is there. */
const UNFINISHED_KEPT = "24h";
const CLEANED_EVERY = "1h";
/**
 * How long a request has to come in: as long as the proxy in front gives it. Left to itself, Zot cuts what
 * comes in and what goes out after a minute, which a large layer takes on any ordinary line.
 */
const RECEIVED_WITHIN = `${REQUEST_TIMEOUT_MS / 1000}s`;
/**
 * How long one takes in all, from its first line to the end of its answer. The proxy sets no end to an
 * answer, so this is what the slowest server has to download the largest layer.
 */
const ANSWERED_WITHIN = "12h";

export interface RegistrySettingsInput {
  panelPasswordHash: string;
  /** Those that open something now. One whose end has passed is the caller's to leave out. */
  accesses: ReadonlyArray<OpenedImages & { passwordHash: string }>;
}

/** The two files a registry goes by, and how to ask it whether it does. */
export interface RegistrySettings {
  config: string;
  passwords: string;
  /**
   * An account that exists in these files and in no others, with the panel's own password. All it can do is
   * look for an image that is not there, so an answer to it other than a refusal says that both were read.
   */
  check: { user: string; image: string };
}

function configOf(accesses: readonly OpenedImages[]): unknown {
  return {
    distSpecVersion: "1.1.1",
    storage: {
      rootDirectory: REGISTRY_DATA_PATH,
      dedupe: true,
      gc: true,
      gcDelay: UNFINISHED_KEPT,
      gcInterval: CLEANED_EVERY,
      // Left out, Zot forgets by itself every image whose tag was sent again, which something may still run.
      retention: {
        dryRun: false,
        delay: UNFINISHED_KEPT,
        policies: [
          {
            repositories: ["**"],
            deleteReferrers: false,
            deleteUntagged: false,
            keepTags: [{ patterns: [".*"] }],
          },
        ],
      },
    },
    http: {
      address: "0.0.0.0",
      port: String(REGISTRY_PORT),
      // Takes what Docker itself sends, and keeps it byte for byte: an image has the same digest here as there.
      compat: ["docker2s2"],
      readTimeout: RECEIVED_WITHIN,
      writeTimeout: ANSWERED_WITHIN,
      auth: { htpasswd: { path: `${REGISTRY_SETTINGS_PATH}/${PASSWORDS_FILE}` }, failDelay: 1 },
      accessControl: {
        repositories: compileRegistryPolicies(accesses),
        adminPolicy: { users: [REGISTRY_PANEL_USER], actions: ["read", "create", "update", "delete"] },
      },
    },
    log: { level: "info" },
    // Its own pages stay off: everything there is to see or to set is in the panel.
    extensions: { search: { enable: true }, ui: { enable: false } },
  };
}

/**
 * A print of what every registry is told, whoever has an access to it. Some of that is only read when it
 * starts, so a version of the panel that says it otherwise shows as a change that waits for a deployment.
 */
export const REGISTRY_START_MARK = createHash("sha256")
  .update(JSON.stringify(configOf([])))
  .digest("hex")
  .slice(0, 16);

const passwordsOf = (accounts: ReadonlyArray<{ name: string; passwordHash: string }>): string =>
  accounts.map(({ name, passwordHash }) => `${name}:${passwordHash}\n`).join("");

/**
 * Pure: the same accesses always make the same files. No password goes through here, only what checks one,
 * and nobody gets in without an account.
 */
export function compileRegistrySettings({
  panelPasswordHash,
  accesses,
}: RegistrySettingsInput): RegistrySettings {
  const panel = { name: REGISTRY_PANEL_USER, passwordHash: panelPasswordHash };
  const mark = createHash("sha256")
    .update(JSON.stringify([configOf(accesses), passwordsOf([panel, ...accesses])]))
    .digest("hex")
    .slice(0, 16);
  const check = { user: `${CHECK_PREFIX}-${mark}`, image: `${CHECK_PREFIX}/${mark}` };
  const checking: OpenedImages = { name: check.user, images: [check.image], level: "pull" };
  return {
    config: `${JSON.stringify(configOf([...accesses, checking]), null, 2)}\n`,
    passwords: passwordsOf([panel, { name: check.user, passwordHash: panelPasswordHash }, ...accesses]),
    check,
  };
}
