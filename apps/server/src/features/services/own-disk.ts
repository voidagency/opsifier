import { stat } from "node:fs/promises";
import { join } from "node:path";

/** The disk a folder is on, by the number the system gives it. Null when there is no such folder. */
export const deviceOf = (path: string): Promise<number | null> =>
  stat(path).then(
    (found) => (found.isDirectory() ? found.dev : null),
    () => null,
  );

/** Whether a disk has been mounted on the volumes of a service, apart from the one the service's folder is on. */
export async function hasDiskOfItsOwn(serviceFolder: string): Promise<boolean> {
  const [around, volumes] = await Promise.all([
    deviceOf(serviceFolder),
    deviceOf(join(serviceFolder, "volumes")),
  ]);
  return volumes !== null && volumes !== around;
}
