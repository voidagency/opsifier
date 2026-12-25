/** The processors a server of the panel can have, by the names Docker gives them. */
export type Processor = "amd64" | "arm64";

const NAMES: ReadonlyMap<string, Processor> = new Map([
  ["amd64", "amd64"],
  ["x64", "amd64"],
  ["x86_64", "amd64"],
  ["arm64", "arm64"],
  ["aarch64", "arm64"],
]);

/**
 * Reads a processor under any of its names, or as a platform such as `linux/arm64/v8`. Null for one that no
 * server of the panel has.
 */
export function processorOf(name: string | null | undefined): Processor | null {
  const [architecture = ""] = (name ?? "").replace(/^linux\//, "").split("/");
  return NAMES.get(architecture) ?? null;
}

export const platformOf = (processor: Processor): string => `linux/${processor}`;

/** What people call it. */
export const processorName = (processor: Processor): string => (processor === "amd64" ? "x86_64" : processor);

/** The other one: a program that isn't made for a server's own processor is made for this one, or for none. */
export const otherThan = (processor: Processor): Processor => (processor === "amd64" ? "arm64" : "amd64");
