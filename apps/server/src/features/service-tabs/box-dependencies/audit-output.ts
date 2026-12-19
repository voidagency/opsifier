import { z } from "zod";

export const incomplete = (line: string) =>
  /failed|could not|unreachable|timed out|not fully loaded|using cache|connection refused|couldn't|not available|curl error|network error|unable to (load|fetch|download|connect)|could not resolve|partial (results|report)|skipping (registry|repository)|network is disabled/i.test(
    line,
  );
const diagnostic = z
  .union([z.null(), z.literal(false), z.literal(""), z.array(z.never()), z.strictObject({})])
  .optional();
const diagnostics = z.object({
  error: diagnostic,
  errors: diagnostic,
  "ignored-advisories": diagnostic,
  warnings: z.unknown().optional(),
});
export function readToolOutput(exit: number, stderr: readonly string[], raw: string, audit: boolean) {
  if ((exit !== 0 && !(audit && exit === 1)) || stderr.some(incomplete)) {
    throw new Error("The advisory registry or scanner failed. No result was recorded.");
  }
  const data: unknown = JSON.parse(raw);
  const status = diagnostics.safeParse(data);
  if (!status.success || (status.data.warnings && incomplete(JSON.stringify(status.data.warnings))))
    throw new Error("The registry or scanner returned an incomplete report.");
  return data;
}
