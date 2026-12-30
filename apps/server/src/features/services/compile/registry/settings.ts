import { createHash } from "node:crypto";
import { REGISTRY_PORT } from "@opsifier/contract";
import { REQUEST_TIMEOUT_MS } from "../../../../core/config";
import { REGISTRY_DATA_PATH } from "../../../registry/spec";
import { compileRegistryPolicies, type OpenedImages } from "./access";

/** Where the registry reads what the panel writes for it. */
export const REGISTRY_SETTINGS_PATH = "/etc/zot";
export const CONFIG_FILE = "config.json";
export const PASSWORDS_FILE = "htpasswd";
/** What a copy signs in with to the registry it copies. There is none for a registry that copies nothing. */
export const SOURCE_FILE = "source.json";

/** The account the panel reads and deletes with. */
export const REGISTRY_PANEL_USER = "opsifier";
const CHECK_PREFIX = "opsifier-check";
/** The account the panel looks at a registry with from outside, while it changes places with another. */
export const TRY_USER = "opsifier-try";
/** The account the services of this panel take their images with. It reads what is open to their projects. */
export const REGISTRY_SERVICES_USER = "opsifier-services";
/** The account a copy reads its original with. Each has its own, which goes with it. */
export const copyUser = (id: string): string => `opsifier-copy-${id}`;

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

/** The registry a copy takes its images from. */
export interface RegistrySource {
  url: string;
  user: string;
  /** In the clear: Zot has to say it. */
  password: string;
  passwordHash: string;
}

export interface RegistrySettingsInput {
  panelPasswordHash: string;
  /** Those that open something now. One whose end has passed is the caller's to leave out. */
  accesses: ReadonlyArray<OpenedImages & { passwordHash: string }>;
  source?: RegistrySource | null;
}

/** The files a registry goes by, and how to ask it whether it does. */
export interface RegistrySettings {
  config: string;
  passwords: string;
  /** Holds a password in the clear. Null for a registry that copies nothing. */
  source: string | null;
  /**
   * An account that exists in these files and in no others, with the panel's own password. All it can do is
   * look for an image that is not there, so an answer to it other than a refusal says that both were read.
   */
  check: { user: string; image: string };
}

/** How long Zot waits before it asks again for a version it could not get, and how many times it does. */
const RETRIES = { maxRetries: 3, retryDelay: "2s" };

/**
 * A copy takes a version from the original when it is asked for that version, and never by itself: going
 * through everything, Zot reads each image there again, which counts as a download each time.
 */
const syncOf = ({ url }: Pick<RegistrySource, "url">): unknown => ({
  enable: true,
  credentialsFile: `${REGISTRY_SETTINGS_PATH}/${SOURCE_FILE}`,
  registries: [
    { urls: [url], ...RETRIES, onDemand: true, ...(url.startsWith("https:") ? { tlsVerify: true } : {}) },
  ],
});

/** Zot looks its credentials up by the address without its transport. */
const credentialsFor = ({ url, user, password }: RegistrySource): string =>
  `${JSON.stringify({ [url.replace(/^https?:\/\//, "")]: { username: user, password } }, null, 2)}\n`;

function configOf(accesses: readonly OpenedImages[], source: RegistrySource | null = null): unknown {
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
    extensions: {
      search: { enable: true },
      ui: { enable: false },
      ...(source === null ? {} : { sync: syncOf(source) }),
    },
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
 * Pure: the same accesses always make the same files. Of the passwords of those who come in, only what checks
 * one goes through here, and nobody gets in without an account. The one password there is in the clear is a
 * copy's own, for the registry it copies.
 */
export function compileRegistrySettings({
  panelPasswordHash,
  accesses,
  source = null,
}: RegistrySettingsInput): RegistrySettings {
  const panel = { name: REGISTRY_PANEL_USER, passwordHash: panelPasswordHash };
  // Another password has to show in the first file, the only one Zot watches: this mark is in it.
  const from = source === null ? [] : [source.passwordHash];
  const mark = createHash("sha256")
    .update(JSON.stringify([configOf(accesses, source), passwordsOf([panel, ...accesses]), ...from]))
    .digest("hex")
    .slice(0, 16);
  const check = { user: `${CHECK_PREFIX}-${mark}`, image: `${CHECK_PREFIX}/${mark}` };
  const checking: OpenedImages = { name: check.user, images: [check.image], level: "pull" };
  return {
    config: `${JSON.stringify(configOf([...accesses, checking], source), null, 2)}\n`,
    passwords: passwordsOf([panel, { name: check.user, passwordHash: panelPasswordHash }, ...accesses]),
    source: source === null ? null : credentialsFor(source),
    check,
  };
}
