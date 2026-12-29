import { join } from "node:path";
import { REGISTRY_SETTINGS_PATH } from "./settings";

const ZOT_VERSION = "2.1.24";
/** The digest of that release's index, which holds the image of each processor. */
const ZOT_DIGEST = "sha256:d8e106547699efc16c0267d7ff29efd7b17d93ecfc8c3b4d76437c2a690d9030";

/** What a registry runs. The panel picks it, so a new release comes with the panel's own. */
export const REGISTRY_IMAGE = `ghcr.io/project-zot/zot:v${ZOT_VERSION}@${ZOT_DIGEST}`;

/**
 * Where the files of its settings are, on the server. The folder is what is mounted: a file mounted by itself
 * would go on showing what it held when the container started, once another has taken its name.
 */
export const registrySettingsDir = (dataDir: string, project: string, service: string): string =>
  join(dataDir, "projects", project, service, "files", "registry");

export const registrySettingsMount = (dataDir: string, project: string, service: string) => ({
  Type: "bind" as const,
  Source: registrySettingsDir(dataDir, project, service),
  Target: REGISTRY_SETTINGS_PATH,
  ReadOnly: true,
});

/** On the container of a registry: {@link REGISTRY_START_MARK}, as it was when this one was deployed. */
export const START_SETTINGS_LABEL = "opsifier.start-settings";

export {
  isRegistryRoute,
  isRegistryRule,
  REGISTRY_PATHS,
  REGISTRY_ROOT,
  registryRouteName,
  registryRule,
} from "./route";
export * from "./settings";
