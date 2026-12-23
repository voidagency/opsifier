import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import type { VolumeInfo } from "../../core/docker";
import { isDatabaseRecord } from "../databases/service";
import { helperImage } from "../server/disk";
import { qualifiedName } from "../services/compile/names";
import { findService, listServiceRecords } from "../services/repo";
import { restoreStackVolumesDirectory, restoreStackVolumesFile } from "./pending";

/**
 * The volumes of Compose stacks. Docker keeps them, out of the panel's sight, which is its own data
 * directory: a container of the panel's image is given them, to be read for a backup or filled after one.
 */

const COMPOSE_PROJECT = "com.docker.compose.project";
const NAMELESS = "com.docker.volume.anonymous";

/** Docker's own rule for a volume's name, which is also what makes it a safe folder's name. */
const volumeName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);

const stackVolume = z.object({
  name: volumeName,
  projectName: z.string(),
  serviceName: z.string(),
  labels: z.record(z.string(), z.string()),
});
export type StackVolume = z.infer<typeof stackVolume>;

export const stackVolumeList = z.object({ volumes: z.array(stackVolume) });

export interface StackVolumes {
  /** What a backup copies, by name. */
  held: StackVolume[];
  /** What it can't, with the reason: a folder of another server, for one. */
  leftOut: Array<{ name: string; reason: string }>;
  /** Where a stack keeps files in a volume that has no name, which nothing could find again. */
  nameless: string[];
}

/** Docker names one after a digest when nobody does. It says so itself since version 23. */
const isNameless = ({ name, labels }: VolumeInfo): boolean =>
  labels[NAMELESS] !== undefined || /^[0-9a-f]{64}$/.test(name);

/**
 * The volumes of this panel's stacks: those Compose made for them, and any other their containers mount,
 * such as one their file calls `external`. The volume of a managed database has its export.
 */
export async function listStackVolumes(deps: Pick<AppDeps, "db" | "docker">): Promise<StackVolumes> {
  const records = listServiceRecords(deps.db);
  const stacks = new Map(
    records
      .filter((record) => record.type === "compose")
      .map((record) => [qualifiedName(record.projectName, record.name), record]),
  );
  const found: StackVolumes = { held: [], leftOut: [], nameless: [] };
  if (stacks.size === 0) {
    return found;
  }
  const exported = new Set(records.filter(isDatabaseRecord).map((record) => record.spec.database.volume));
  const mountedBy = new Map(
    (await deps.docker.listComposeContainers()).flatMap((container) =>
      (container.volumes ?? []).map(({ name, target }) => [name, { container, target }] as const),
    ),
  );
  for (const volume of await deps.docker.listVolumes()) {
    const mounted = mountedBy.get(volume.name);
    const record =
      stacks.get(volume.labels[COMPOSE_PROJECT] ?? "") ?? stacks.get(mounted?.container.project ?? "");
    if (record === undefined || exported.has(volume.name)) {
      continue;
    }
    if (mounted !== undefined && isNameless(volume)) {
      const { container, target } = mounted;
      found.nameless.push(`${target} of ${container.child} in ${record.projectName}/${record.name}`);
      continue;
    }
    if (volume.driver !== "local" || Object.keys(volume.options ?? {}).length > 0) {
      found.leftOut.push({ name: volume.name, reason: "its files are not kept by Docker on this server" });
      continue;
    }
    found.held.push({
      name: volume.name,
      projectName: record.projectName,
      serviceName: record.name,
      labels: volume.labels,
    });
  }
  found.held.sort((a, b) => a.name.localeCompare(b.name));
  found.nameless.sort((a, b) => a.localeCompare(b));
  return found;
}

/** Marks beside a volume's files how far the restore got with it, for a panel that restarts halfway. */
const begunFile = (folder: string) => `${folder}.begun`;
const doneFile = (folder: string) => `${folder}.done`;

/** Makes a volume again and fills it from the backup's files. Throws with what stood in the way. */
async function fillVolume(
  deps: AppDeps,
  { name, labels }: StackVolume,
  folder: string,
  ctx: ActionContext,
): Promise<void> {
  const image = await helperImage(deps);
  if (image === null) {
    throw new Error("the image to fill it from could not be told");
  }
  await writeFile(begunFile(folder), "");
  await deps.docker.createVolume({ name, labels });
  const { exitCode, stderr } = await deps.docker.runHelper({
    image,
    command: ["cp", "-a", "/from/.", "/to/"],
    binds: [`${folder}:/from:ro`, `${name}:/to:nocopy`],
    signal: ctx.signal,
  });
  if (exitCode !== 0) {
    throw new Error(stderr.trim().split("\n").at(-1) || `exit code ${exitCode}`);
  }
  await writeFile(doneFile(folder), "");
}

export interface VolumesBack {
  problems: string[];
  /** The stacks, as `project/service`, that would start on an empty volume, or on half of one. */
  notReady: ReadonlySet<string>;
}

/**
 * After `install.sh --restore`: makes each stack's volumes again, with the labels Compose knows them by,
 * and fills them. A volume that is already on this server is never written to. One that can't be brought
 * back keeps none of the others from it.
 */
export async function bringStackVolumesBack(deps: AppDeps, ctx: ActionContext): Promise<VolumesBack> {
  const { dataDir } = deps.config;
  const problems: string[] = [];
  const notReady = new Set<string>();
  const list = restoreStackVolumesFile(dataDir);
  if (!existsSync(list)) {
    return { problems, notReady };
  }
  const { volumes } = stackVolumeList.parse(JSON.parse(await readFile(list, "utf8")));
  for (const volume of volumes) {
    ctx.signal.throwIfAborted();
    const stack = `${volume.projectName}/${volume.serviceName}`;
    const label = `${stack}, volume ${volume.name}`;
    const folder = join(restoreStackVolumesDirectory(dataDir), volume.name);
    if (existsSync(doneFile(folder))) {
      ctx.log(`${label}: filled before the panel restarted.`);
      continue;
    }
    if (findService(deps.db, volume.projectName, volume.serviceName) === undefined || !existsSync(folder)) {
      ctx.log(`${label}: nothing to bring back.`);
      continue;
    }
    try {
      if (!existsSync(begunFile(folder)) && (await deps.docker.inspectVolume(volume.name)) !== null) {
        problems.push(
          `${label}: a volume of this name is already on this server, so it was left as it is. The backup's files are in ${folder}.`,
        );
        continue;
      }
      await fillVolume(deps, volume, folder, ctx);
    } catch (error) {
      ctx.signal.throwIfAborted();
      const reason = error instanceof Error ? error.message : String(error);
      problems.push(
        `${label}: its files could not be put back (${reason}), so ${stack} was not deployed. They are in ${folder}.`,
      );
      notReady.add(stack);
      continue;
    }
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    ctx.log(`${label}: back`);
  }
  return { problems, notReady };
}

/** Writes down which volumes a backup holds, and makes the folders they are seen at in it. */
export async function stageStackVolumes(
  staging: string,
  volumes: readonly StackVolume[],
): Promise<Array<{ name: string; path: string }>> {
  await writeFile(join(staging, "state", "stack-volumes.json"), JSON.stringify({ volumes }, null, 2), {
    mode: 0o600,
  });
  const mounts: Array<{ name: string; path: string }> = [];
  for (const { name } of volumes) {
    const path = join(staging, "volumes", volumeName.parse(name));
    await mkdir(path, { recursive: true, mode: 0o700 });
    mounts.push({ name, path });
  }
  return mounts;
}
