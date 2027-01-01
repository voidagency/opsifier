import type { AppDeps } from "../../core/context";
import type { LinkHealth } from "../../core/link/protocol";
import { readDisk } from "../server/disk";
import { stateOf } from "./cleanup/settings";
import { findImages } from "./images-folder";
import { listRegistries, type RegistryRecord } from "./record";

type Disk = LinkHealth["disks"][number];

async function measure(deps: AppDeps, record: RegistryRecord): Promise<Disk[]> {
  const images = await findImages(deps, record);
  if (images?.disk !== "own") {
    return [];
  }
  const disk = await readDisk(images.path);
  if (disk === null) {
    return [];
  }
  const { projectName, name, spec } = record;
  return [
    {
      path: images.path,
      usedBytes: disk.usedBytes,
      totalBytes: disk.totalBytes,
      registry: { projectName, name, cleanup: stateOf(spec.registry.cleanup) },
    },
  ];
}

/** One after the other: only so many files can be asked for at once, and a silent disk holds one for as long as it is. */
async function measureAll(deps: AppDeps): Promise<Disk[]> {
  const disks: Disk[] = [];
  for (const record of listRegistries(deps)) {
    if (record.spec.registry.copyOf === null) {
      disks.push(...(await measure(deps, record)));
    }
  }
  return disks;
}

const measuring = new WeakMap<AppDeps, Promise<Disk[]>>();

/**
 * The disks that registries of this server have to themselves, which no other reading covers. A copy is left
 * out: it goes by the rules of its original, and says by itself that it has no room for what it lacks.
 *
 * Asked once at a time. A disk that is on another machine can hold whoever asks for as long as that machine is
 * silent, and only so many questions can be held before the panel does nothing else.
 */
export function readRegistryDisks(deps: AppDeps): Promise<Disk[]> {
  const known = measuring.get(deps);
  if (known !== undefined) {
    return known;
  }
  const fresh = measureAll(deps);
  measuring.set(deps, fresh);
  const over = () => measuring.delete(deps);
  fresh.then(over, over);
  return fresh;
}
