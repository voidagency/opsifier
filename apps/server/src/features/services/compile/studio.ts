import { join } from "node:path";
import type { DockerDriver, SwarmServiceSpec } from "../../../core/docker";
import type { StoredStudioFolders } from "../../studio/stored";
import type { ContainerMount, MountFile } from "./mounts";

/**
 * The folders of a repository that a site of a copied project reads in place of its image's, for the Studio.
 *
 * The project's agent writes in the folder they are in, and could put a link in place of any of them. Docker
 * follows the links of a folder it is given by its path, wherever they lead on the server; it looks for a folder
 * of a volume without ever leaving that volume. So the project's folder is a volume here, and each of these a
 * part of it. That volume holds nothing by itself: without it, the project's folder stays as it is.
 */

const SCAN_DIR = "PHP_INI_SCAN_DIR";
/** Where PHP finds the Studio's settings, in the site's container. */
const PHP_DIR = "/opsifier/php";
/** An empty name in that list is the folder PHP was built to look in. */
const ONLY_BUILT_IN = `${SCAN_DIR}=:${PHP_DIR}`;
const PHP_SETTINGS = `; Opsifier Studio: a file that changed is read again at the next request.
opcache.validate_timestamps=1
opcache.revalidate_freq=0
`;

/** Names the Studio project on the Docker volume that stands for its folder. */
export const STUDIO_LABEL = "opsifier.studio";
/** The Docker volume that stands for a Studio project's folder. */
export const studioVolumeName = (app: string): string => `opsifier-studio_${app}`;

export interface CompiledFolders {
  mounts: ContainerMount[];
  files: MountFile[];
  env: string[];
}

/** `env` is what the container has without them, and what it has with them comes back. */
export function compileStudioFolders(
  studio: StoredStudioFolders | null,
  { env, directory }: { env: string[]; directory: string },
): CompiledFolders {
  if (studio === null) {
    return { mounts: [], files: [], env };
  }
  const mounts = studio.folders.flatMap(({ from, to }): ContainerMount[] => [
    {
      Type: "volume",
      Source: studioVolumeName(studio.app),
      Target: to,
      ReadOnly: true,
      VolumeOptions: {
        // Or a folder that is empty in the repository would be filled with the image's files.
        NoCopy: true,
        Labels: { [STUDIO_LABEL]: studio.app },
        DriverConfig: { Name: "local", Options: { type: "none", o: "bind", device: studio.hostDir } },
        ...(from === "" ? {} : { Subpath: from }),
      },
    },
    // The whole repository is there, so its history would be too, for anybody who asks the site for it.
    ...(from === "" ? [{ Type: "tmpfs" as const, Target: join(to, ".git"), ReadOnly: true }] : []),
  ]);
  if (!studio.php) {
    return { mounts, files: [], env };
  }
  const settings = join(directory, "files", "studio-php.ini");
  const isScanDir = (entry: string) => entry.startsWith(`${SCAN_DIR}=`);
  const own = env.findLast(isScanDir);
  return {
    mounts: [...mounts, { Type: "bind", Source: settings, Target: `${PHP_DIR}/studio.ini`, ReadOnly: true }],
    files: [{ path: settings, content: PHP_SETTINGS, mode: 0o644 }],
    env: [
      ...env.filter((entry) => !isScanDir(entry)),
      own === undefined ? ONLY_BUILT_IN : `${own}:${PHP_DIR}`,
    ],
  };
}

/**
 * An image may say where its PHP reads its settings, and a variable of the service takes the place of the
 * image's: the Studio's folder goes after the image's own then, never instead of it.
 */
export async function besideImagePhp(
  { docker }: { docker: Pick<DockerDriver, "readImage"> },
  swarmSpec: SwarmServiceSpec,
): Promise<SwarmServiceSpec> {
  const { ContainerSpec: container } = swarmSpec.TaskTemplate;
  if (container.Env?.includes(ONLY_BUILT_IN) !== true) {
    return swarmSpec;
  }
  const image = await docker.readImage(container.Image, async ({ env }) => env);
  const said = image.find((entry) => entry.startsWith(`${SCAN_DIR}=`));
  if (said === undefined) {
    return swarmSpec;
  }
  const Env = container.Env.map((entry) => (entry === ONLY_BUILT_IN ? `${said}:${PHP_DIR}` : entry));
  return {
    ...swarmSpec,
    TaskTemplate: { ...swarmSpec.TaskTemplate, ContainerSpec: { ...container, Env } },
  };
}
