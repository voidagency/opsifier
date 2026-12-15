import {
  type ImageScanSummary,
  VULNERABILITY_SEVERITIES,
  type VulnerabilitySeverity,
} from "@opsifier/contract";
import { useTranslation } from "react-i18next";
import { cn } from "../../../../lib/cn";

/** Each severity has its colour and its own shape, so it reads without colour too. */
const marks: Record<VulnerabilitySeverity, string> = {
  critical: "rotate-45 bg-bad",
  high: "bg-bad",
  medium: "bg-busy",
  low: "bg-off",
  unknown: "border border-muted",
};

export function SeverityMark({
  severity,
  className,
}: {
  severity: VulnerabilitySeverity;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn("inline-block size-2 shrink-0 rounded-[1px]", marks[severity], className)}
    />
  );
}

/** A severity in words, after its mark. */
export function SeverityLabel({ severity }: { severity: VulnerabilitySeverity }) {
  const { t } = useTranslation("service-vulnerabilities");
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap",
        severity === "critical" && "font-medium",
      )}
    >
      <SeverityMark severity={severity} />
      {t(`severity.${severity}`)}
    </span>
  );
}

/** The counts of a scan in one line, most severe first, leaving out the severities it did not find. */
export function SeverityCounts({ summary }: { summary: ImageScanSummary }) {
  const { t } = useTranslation("service-vulnerabilities");
  if (summary.total === 0) {
    return <span className="text-muted">{t("history.none")}</span>;
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
      {VULNERABILITY_SEVERITIES.filter((severity) => summary.bySeverity[severity] > 0).map((severity) => (
        <span key={severity} className="inline-flex items-center gap-1.5 tabular-nums">
          <SeverityMark severity={severity} />
          {t(`counts.${severity}`, { count: summary.bySeverity[severity] })}
        </span>
      ))}
    </span>
  );
}
