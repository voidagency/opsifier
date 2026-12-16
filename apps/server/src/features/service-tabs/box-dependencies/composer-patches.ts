import { z } from "zod";
import { jsonIn } from "./text";

/**
 * cweagans/composer-patches applies the changes a project makes to its dependencies, each a patch for one
 * package. Its first version skips a patch that does not apply, and Composer still ends well: only what it
 * printed says that a change is gone. Its second stops Composer there, as the first does when the project
 * asks it to.
 */
export const PATCHES_PLUGIN = "cweagans/composer-patches";

/** A patch as it is announced, by its address first: `    patches/loop.patch (Let it loop)`. */
const ANNOUNCED = /^ {4}(\S.*?) \(.*\)$/;
const SKIPPED = /^ +Could not apply patch! Skipping\. The error was: (.+)$/;
/** What is said of a patch that was tried. Of one that never got that far, it is why. */
const TRIED = /^Cannot apply patch (.+)$/;

const list = z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]);
const projectExtra = z.object({
  extra: z.looseObject({
    patches: list.optional().catch(undefined),
    "patches-ignore": list.optional().catch(undefined),
    "enable-patching": z.boolean().optional().catch(undefined),
  }),
});

const isFilled = (value: z.infer<typeof list> | undefined): boolean =>
  value !== undefined && Object.keys(value).length > 0;

/** Whether the first version has anything to apply in this project. It does nothing unless asked. */
export function asksForPatches(manifest: string): boolean {
  const parsed = projectExtra.safeParse(jsonIn(manifest));
  if (!parsed.success) {
    return false;
  }
  const { extra } = parsed.data;
  return (
    isFilled(extra.patches) ||
    isFilled(extra["patches-ignore"]) ||
    extra["patches-file"] !== undefined ||
    extra["enable-patching"] === true
  );
}

/** The patches Composer went on without, by their address, each with why it was not even tried. */
export function skippedPatches(lines: readonly string[]): Map<string, string | null> {
  const skipped = new Map<string, string | null>();
  let announced: string | undefined;
  for (const line of lines) {
    announced = ANNOUNCED.exec(line)?.[1] ?? announced;
    const error = SKIPPED.exec(line)?.[1];
    if (error !== undefined) {
      const tried = TRIED.exec(error)?.[1];
      const patch = tried ?? announced;
      if (patch !== undefined) {
        skipped.set(patch, tried === undefined ? error : null);
      }
    }
  }
  return skipped;
}
