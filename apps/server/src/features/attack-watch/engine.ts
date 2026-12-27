import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PROXY_ROLE_LABEL as ROLE_LABEL } from "../../bootstrap/proxy-container";
import type { AppDeps } from "../../core/context";
import type { PlainContainerSpec } from "../../core/docker";
import { SUCCESS_MARKER } from "../databases/exec";
import { discard } from "../private-network/containers";
import {
  ENGINE_CONTAINER,
  ENGINE_IMAGE,
  ENGINE_ROLE,
  ENGINE_VERSION,
  MADE_FROM_LABEL,
  OWN_FOLDER,
  VISITS_FILE,
  VISITS_FOLDER,
} from "./names";

const CONFIG = `${OWN_FOLDER}/config.yaml`;
const RULES_FOLDER = "/etc/crowdsec";
const DATA_FOLDER = "/var/lib/crowdsec/data";

/** Said by the program below when CrowdSec has nothing to look for. */
export const NO_RULES = "opsifier: there are no rules to watch with";

/**
 * Its own API answers inside the container alone, and it has no account at CrowdSec, where it goes for its
 * rules and for nothing else. All that leaves this server of what it sees is an attacker's address, asked of
 * the DNS for its name: that is how it knows a search engine.
 */
const configFile = `common:
  log_media: stdout
  log_level: warning
config_paths:
  config_dir: ${RULES_FOLDER}/
  data_dir: ${DATA_FOLDER}/
  simulation_path: ${OWN_FOLDER}/simulation.yaml
  hub_dir: ${RULES_FOLDER}/hub/
  index_path: ${RULES_FOLDER}/hub/.index.json
  notification_dir: ${RULES_FOLDER}/notifications/
  plugin_dir: /usr/local/lib/crowdsec/plugins/
crowdsec_service:
  acquisition_path: ${OWN_FOLDER}/visits.yaml
  parser_routines: 1
db_config:
  type: sqlite
  db_path: ${DATA_FOLDER}/crowdsec.db
  use_wal: false
  flush:
    max_items: 5000
    max_age: 2d
api:
  client:
    credentials_path: ${RULES_FOLDER}/local_api_credentials.yaml
  server:
    log_level: warning
    listen_uri: 127.0.0.1:8080
    profiles_path: ${OWN_FOLDER}/profiles.yaml
prometheus:
  enabled: false
`;

const files: Readonly<Record<string, string>> = {
  "config.yaml": configFile,
  // Nothing on this server reads its decisions. Should something ever ask, they are marked as pretended.
  "simulation.yaml": "simulation: true\n",
  "visits.yaml": `source: file
filenames:
  - ${VISITS_FOLDER}/${VISITS_FILE}
labels:
  type: traefik
`,
  "profiles.yaml": `name: would_block
filters:
  - Alert.Remediation == true && Alert.GetScope() == "Ip"
decisions:
  - type: ban
    duration: 4h
on_success: break
`,
};

/**
 * Runs instead of the image's own start, which gives up, over and over, on a server that can't reach
 * CrowdSec's site at that moment. Here the rules it already has do until it can. Those are fetched again
 * at each start, and files are put in place whole, so being stopped halfway leaves nothing broken.
 */
const START_PROGRAM = `rules=${RULES_FOLDER}
data=${DATA_FOLDER}
crowd() { cscli -c ${CONFIG} "$@"; }
if [ "$(cat "$rules/.made-for" 2>/dev/null)" != "$MADE_FOR" ]; then
  find "$rules" -mindepth 1 -delete
  cp -R /staging/etc/crowdsec/patterns "$rules/" &&
    mkdir -p "$rules/hub" "$rules/notifications" &&
    echo "$MADE_FOR" > "$rules/.made-for" || exit 1
fi
for file in /staging/var/lib/crowdsec/data/*; do
  name=\${file##*/}
  if [ -f "$file" ] && [ ! -e "$data/$name" ]; then
    cp "$file" "$data/.new" && mv "$data/.new" "$data/$name" || exit 1
  fi
done
echo "url: http://127.0.0.1:8080" > "$rules/local_api_credentials.yaml"
crowd machines add opsifier --auto --force || exit 1
crowd hub update &&
  crowd parsers install crowdsecurity/syslog-logs crowdsecurity/dateparse-enrich crowdsecurity/geoip-enrich &&
  crowd collections install crowdsecurity/traefik crowdsecurity/http-cve crowdsecurity/whitelist-good-actors &&
  crowd hub upgrade &&
  touch "$rules/.complete" || echo "opsifier: the rules could not be refreshed"
if [ ! -e "$rules/.complete" ]; then
  echo "${NO_RULES}"
  sleep 20
  exit 1
fi
exec crowdsec -c ${CONFIG}
`;

/** Asked of it from inside the container, for what it saw in the last `SINCE`, newest first. */
export const LIST_PROGRAM = `cscli -c ${CONFIG} alerts list -o json --since "$SINCE" --limit "$LIMIT" 2>/dev/null && echo && echo ${SUCCESS_MARKER}`;

/** It reads what anybody on the internet writes, so it may do nothing else, and only take so much. */
const SHUT_IN = {
  confined: { capabilities: [], sysctls: {} },
  limits: { memoryBytes: 512 * 1024 * 1024, cpus: 1, processes: 256 },
};

type Config = Pick<AppDeps, "config">;

const rootFolder = ({ config }: Config): string => join(config.dataDir, "attack-watch");
const ownFolder = (deps: Config): string => join(rootFolder(deps), "config");
const rulesFolder = (deps: Config): string => join(rootFolder(deps), "rules");
const dataFolder = (deps: Config): string => join(rootFolder(deps), "data");
export const visitsFolder = (deps: Config): string => join(rootFolder(deps), "visits");

function engineSpec(deps: Config): PlainContainerSpec {
  const spec: PlainContainerSpec = {
    name: ENGINE_CONTAINER,
    image: ENGINE_IMAGE,
    env: [`MADE_FOR=${ENGINE_VERSION}`],
    labels: { [ROLE_LABEL]: ENGINE_ROLE },
    binds: [
      { source: ownFolder(deps), target: OWN_FOLDER, readOnly: true },
      { source: rulesFolder(deps), target: RULES_FOLDER },
      { source: dataFolder(deps), target: DATA_FOLDER },
      { source: visitsFolder(deps), target: VISITS_FOLDER, readOnly: true },
    ],
    ports: [],
    // Docker's default bridge alone: it reaches the internet, and none of the projects' networks.
    networks: [],
    stopTimeoutSeconds: 10,
    command: ["/bin/sh", "-c", START_PROGRAM],
    ...SHUT_IN,
  };
  const madeFrom = createHash("sha256")
    .update(JSON.stringify([spec, files]))
    .digest("hex")
    .slice(0, 32);
  return { ...spec, labels: { ...spec.labels, [MADE_FROM_LABEL]: madeFrom } };
}

/** Fetches the image when this server doesn't have it. */
export async function fetchEngine(deps: Pick<AppDeps, "docker">, signal?: AbortSignal): Promise<void> {
  if ((await deps.docker.inspectImage(ENGINE_IMAGE)) === null) {
    await deps.docker.pullImage(ENGINE_IMAGE, signal === undefined ? {} : { signal });
  }
}

/** Has it running as this version of the panel wants it. */
export async function keepEngine(
  deps: Pick<AppDeps, "config" | "docker" | "now">,
  refreshEveryMs: number,
): Promise<void> {
  const { docker } = deps;
  const spec = engineSpec(deps);
  const existing = await docker.inspectPlainContainer(ENGINE_CONTAINER);
  if (existing !== null && existing.labels[MADE_FROM_LABEL] === spec.labels[MADE_FROM_LABEL]) {
    if (existing.state === "restarting") {
      return;
    }
    const age = existing.startedAt === null ? 0 : deps.now() - Date.parse(existing.startedAt);
    if (existing.state === "running" && age < refreshEveryMs) {
      return;
    }
    await docker.stopContainer(ENGINE_CONTAINER, { timeoutSeconds: spec.stopTimeoutSeconds });
    await docker.startContainer(ENGINE_CONTAINER);
    return;
  }
  await fetchEngine(deps);
  for (const folder of [ownFolder(deps), rulesFolder(deps), dataFolder(deps), visitsFolder(deps)]) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
  }
  for (const [name, text] of Object.entries(files)) {
    await writeFile(join(ownFolder(deps), name), text, { mode: 0o600 });
  }
  if (existing !== null) {
    await discard(docker, ENGINE_CONTAINER);
  }
  await docker.startContainer(await docker.createPlainContainer(spec));
}

/** Takes it away with everything it kept, the visits it was handed included, and its image. */
export async function removeEngine(deps: Pick<AppDeps, "config" | "docker">): Promise<void> {
  if ((await deps.docker.inspectPlainContainer(ENGINE_CONTAINER)) !== null) {
    await discard(deps.docker, ENGINE_CONTAINER);
  }
  await rm(rootFolder(deps), { recursive: true, force: true });
  // One that somebody else on this server uses stays.
  await deps.docker.removeImage(ENGINE_IMAGE).catch(() => undefined);
}
