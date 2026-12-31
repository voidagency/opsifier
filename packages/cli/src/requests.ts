import type { DryRunAnswer } from "@opsifier/contract";
import { type CommandContext, type CommandResult, type OptionSpec, textFlag } from "./shared";

/** What a program adds to a request that it may have to send again, or that it only wants to try. */
export const requestOptions = {
  "dry-run": { type: "boolean", description: "flag.dryRun" },
  "request-key": { type: "string", description: "flag.requestKey" },
} as const satisfies Record<string, OptionSpec>;

export const isDryRun = ({ flags }: CommandContext): boolean => flags["dry-run"] === true;

/** The key of the request, in the body it goes with. The panel says what a key may be made of. */
export function requestKeyOf(context: CommandContext): { requestKey?: string } {
  const requestKey = textFlag(context, "request-key");
  return requestKey === undefined ? {} : { requestKey };
}

/** What the request would do, then what keeps it from being done now, both in the panel's own words. */
export function dryRunResult({ t }: CommandContext, answer: DryRunAnswer): CommandResult {
  const { wouldRun, steps, reasons } = answer;
  const listed = (heading: string, lines: readonly string[]) =>
    lines.length === 0 ? [] : [heading, ...lines.map((line) => `  - ${line}`)];
  return {
    data: answer,
    text: () =>
      [
        t(wouldRun ? "dryRun.would" : "dryRun.wouldNot"),
        ...listed(
          t("dryRun.reasons"),
          reasons.map(({ message }) => message),
        ),
        ...listed(t("dryRun.steps"), steps),
      ].join("\n"),
  };
}
