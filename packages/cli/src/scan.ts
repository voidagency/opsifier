import type { ServiceRef } from "@opsifier/client";
import {
  type ImageScanWithFindings,
  type ServiceVulnerabilities,
  VULNERABILITY_SEVERITIES,
  type VulnerabilityFinding,
  type VulnerabilitySeverity,
} from "@opsifier/contract";
import { formatTime, renderTable } from "./format";
import { WATCH_SCAN_FORMS, WATCH_SCAN_OPTIONS, WATCH_SCAN_USAGE } from "./security";
import {
  type Command,
  type CommandContext,
  type CommandResult,
  detachOption,
  type Form,
  followed,
  label,
  onlyService,
  positiveInteger,
  runForm,
  textFlag,
  usage,
} from "./shared";

/** The known vulnerabilities of the image a service runs. */

/** Enough to act on at a terminal. JSON holds everything, unless told otherwise. */
const SHOWN_FINDINGS = 20;
const MAX_TITLE_CHARS = 60;

interface Wanted {
  severities: readonly VulnerabilitySeverity[];
  fixable: boolean;
  limit: number | undefined;
}

/** Read before anything is asked of the panel, so that a mistyped one never starts a scan. */
function wantedFrom(context: CommandContext): Wanted {
  const severity = textFlag(context, "severity");
  const limit = textFlag(context, "limit");
  const from =
    severity === undefined
      ? VULNERABILITY_SEVERITIES.length - 1
      : VULNERABILITY_SEVERITIES.indexOf(severity as VulnerabilitySeverity);
  if (from === -1) {
    throw usage(
      context.t("usage.severity", {
        value: severity as string,
        severities: VULNERABILITY_SEVERITIES.join(", "),
      }),
    );
  }
  return {
    severities: VULNERABILITY_SEVERITIES.slice(0, from + 1),
    fixable: context.flags.fixable === true,
    limit: limit === undefined ? undefined : positiveInteger(context, limit),
  };
}

const shortened = (text: string): string =>
  text.length <= MAX_TITLE_CHARS ? text : `${text.slice(0, MAX_TITLE_CHARS - 1)}…`;

function scanText(
  context: CommandContext,
  target: ServiceRef,
  document: ServiceVulnerabilities,
  latest: ImageScanWithFindings,
  matching: readonly VulnerabilityFinding[],
  wanted: Wanted,
): string {
  const { t, styles } = context;
  const { bySeverity, total, fixable } = latest.summary;
  const shown = matching.slice(0, wanted.limit ?? SHOWN_FINDINGS);
  const rest = matching.length - shown.length;
  return [
    t("scan.heading", { target: label(target), image: latest.image, date: formatTime(latest.scannedAt) }),
    t("scan.counts", { ...bySeverity, total, fixable }),
    ...(latest.os?.endOfLife === true ? [t("scan.endOfLife", { os: latest.os.name })] : []),
    ...(document.runningImageId !== null && document.runningImageId !== latest.imageId
      ? [t("scan.imageChanged")]
      : []),
    ...(latest.simulated ? [styles.dim(t("simulated"))] : []),
    "",
    shown.length === 0
      ? t(total === 0 ? "scan.clean" : "scan.noneMatch")
      : renderTable(
          [
            t("col.severity"),
            t("col.advisory"),
            t("col.package"),
            t("col.installed"),
            t("col.fixedIn"),
            t("col.title"),
          ],
          shown.map((finding) => [
            t(`severity.${finding.severity}`),
            finding.id,
            finding.packageName,
            finding.installedVersion,
            finding.fixedVersion ?? "-",
            shortened(finding.title ?? ""),
          ]),
        ),
    ...(rest > 0 ? [styles.dim(t("scan.more", { count: rest, limit: matching.length }))] : []),
  ].join("\n");
}

async function report(context: CommandContext, target: ServiceRef, wanted: Wanted): Promise<CommandResult> {
  const { t } = context;
  const document = await context.api.vulnerabilities(target);
  const { latest, unavailable } = document;
  if (latest === null) {
    return {
      data: document,
      text: () => t(`scan.${unavailable ?? "none"}`, { target: label(target) }),
    };
  }
  const matching = latest.findings.filter(
    ({ severity, fixedVersion }) =>
      wanted.severities.includes(severity) && (!wanted.fixable || fixedVersion !== null),
  );
  return {
    // The counts stay those of the whole scan: only the list of findings is narrowed.
    data: { ...document, latest: { ...latest, findings: matching.slice(0, wanted.limit) } },
    text: () => scanText(context, target, document, latest, matching, wanted),
  };
}

const filters = ["severity", "fixable", "limit"];

const FORMS: Readonly<Record<string, Form>> = {
  "": {
    flags: filters,
    async run(context, next) {
      const wanted = wantedFrom(context);
      return report(context, await onlyService(context, next), wanted);
    },
  },
  run: {
    flags: [...filters, "detach"],
    async run(context, next) {
      const wanted = wantedFrom(context);
      const target = await onlyService(context, next);
      const action = await context.api.scanImage(target);
      return followed(context, action, target, () => report(context, target, wanted));
    },
  },
  ...WATCH_SCAN_FORMS,
};

export const SCAN_COMMAND: Command = {
  name: "scan",
  group: "everyday",
  verbs: ["run", "history", "diff", "accept", "exceptions"],
  args: "[<project>/<service>] [--severity high] [--fixable] [--limit 50]",
  more: [
    "scan run [<project>/<service>] [--severity high] [--fixable] [--limit 50] [--detach]",
    ...WATCH_SCAN_USAGE,
  ],
  options: {
    severity: { type: "string", description: "flag.severity" },
    fixable: { type: "boolean", description: "flag.fixable" },
    limit: { type: "string", short: "n", description: "flag.limit" },
    ...detachOption,
    ...WATCH_SCAN_OPTIONS,
  },
  run: (context) => runForm(context, "scan", FORMS),
};
