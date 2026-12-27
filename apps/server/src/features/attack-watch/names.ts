/** CrowdSec's own release, and the image of it that runs: pinned, so that nobody can put another in its place. */
export const ENGINE_VERSION = "1.8.3";
export const ENGINE_IMAGE = `crowdsecurity/crowdsec:v${ENGINE_VERSION}@sha256:37c8e8120838a18e1e27e1cd175764018143121972f3934ae801129fcc3c3c42`;

export const ENGINE_CONTAINER = "opsifier-attack-watch";
export const ENGINE_ROLE = "attack-watch";
/** Names what the container was made from: another one means it has to be made again. */
export const MADE_FROM_LABEL = "opsifier.made-from";

/** Where the container finds what this server gives it. */
export const OWN_FOLDER = "/opsifier";
export const VISITS_FOLDER = "/visits";
export const VISITS_FILE = "visits.log";
