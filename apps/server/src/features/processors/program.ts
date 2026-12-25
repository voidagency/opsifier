import { posix } from "node:path";
import type { AppDeps } from "../../core/context";
import type { ImageContents } from "../../core/docker";
import { HEAD_BYTES, machineOf } from "./elf";
import { type Processor, processorOf } from "./kinds";

/** Where a container looks for a program that is given by its name alone, when its image doesn't say. */
const DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
/** Enough of a script to read its first line, which Linux itself reads no further. */
const SCRIPT_BYTES = 256;
/** A script can be read by another script. Linux follows four of them. */
const MAX_INTERPRETERS = 4;

/** The files a program can be, in the order they are looked for. */
function placesOf(program: string, { env, directory }: Pick<ImageContents, "env" | "directory">): string[] {
  if (program.includes("/")) {
    return [posix.resolve("/", directory, program)];
  }
  const path = env.find((entry) => entry.startsWith("PATH="))?.slice("PATH=".length) || DEFAULT_PATH;
  return path
    .split(":")
    .filter((folder) => folder !== "")
    .map((folder) => posix.resolve("/", directory, folder, program));
}

/** What reads a script, from its first line. */
const interpreterOf = (head: Buffer): string | null =>
  /^#![ \t]*([^\s\0]+)/.exec(head.toString("latin1"))?.[1] ?? null;

/**
 * What the program an image starts is made for: the program itself, or the one that reads it when it is a
 * script. Null when it can't be told, as for an image that starts nothing by itself.
 */
export async function programMadeFor(image: ImageContents): Promise<Processor | "other" | null> {
  let [program] = image.argv;
  for (let read = 0; program !== undefined && read <= MAX_INTERPRETERS; read += 1) {
    let next: string | undefined;
    for (const place of placesOf(program, image)) {
      const head = await image.head(place, Math.max(HEAD_BYTES, SCRIPT_BYTES));
      if (head === null) {
        continue;
      }
      const machine = machineOf(head);
      if (machine !== null) {
        return machine;
      }
      next = interpreterOf(head) ?? undefined;
      break;
    }
    program = next;
  }
  return null;
}

/** How long an image is looked into before what it says of itself is taken for it. */
const READ_TIMEOUT_MS = 20_000;

/**
 * What an image on this server is made for. Its own word is not enough: one put together from files, or built
 * around a program that was compiled elsewhere, says it is for the processor it was put together on. So the
 * program it starts is looked at, and only when that says nothing is the image believed.
 */
export async function imageMadeFor(
  deps: Pick<AppDeps, "docker" | "logger">,
  ref: string,
  signal?: AbortSignal,
): Promise<Processor | "other" | null> {
  const limit = AbortSignal.timeout(READ_TIMEOUT_MS);
  try {
    const program = await deps.docker.readImage(ref, programMadeFor, {
      signal: signal === undefined ? limit : AbortSignal.any([signal, limit]),
    });
    if (program !== null) {
      return program;
    }
  } catch (error) {
    signal?.throwIfAborted();
    deps.logger.debug({ err: error, image: ref }, "Could not look at what an image starts");
  }
  const declared = (await deps.docker.inspectImage(ref))?.architecture ?? null;
  return declared === null ? null : (processorOf(declared) ?? "other");
}
