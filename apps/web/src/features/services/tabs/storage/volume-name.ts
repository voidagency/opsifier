import { resourceName } from "@opsifier/contract";

/** A name for the volume that would hold a folder: the folder's own, as volumes are named. */
export function volumeNameFor(path: string, taken: readonly string[]): string {
  const last = path.split("/").findLast((part) => /[a-z0-9]/i.test(part)) ?? "";
  const asked = last
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40)
    .replace(/^-|-$/g, "");
  const name = resourceName.safeParse(asked).success ? asked : "data";
  let free = name;
  for (let number = 2; taken.includes(free); number += 1) {
    free = `${name}-${number}`;
  }
  return free;
}
