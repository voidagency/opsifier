import {
  type ImageScanWithFindings,
  VULNERABILITY_SEVERITIES,
  type VulnerabilityFinding,
  type VulnerabilitySeverity,
} from "@opsifier/contract";
import { ExternalLink } from "lucide-react";
import { Fragment, type ReactNode, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../../../lib/cn";
import { Button, Checkbox, Input, Lamp, Segmented, Table, TBody, TD, TH, THead, TR } from "../../../../ui";
import { SeverityLabel, SeverityMark } from "./Severity";

/** Rows drawn at a time: a scan keeps up to 5000 findings, too many to draw at once. */
const PAGE = 100;

type Kind = "all" | VulnerabilityFinding["kind"];

interface Filters {
  severity: VulnerabilitySeverity | null;
  kind: Kind;
  fixable: boolean;
  search: string;
}

const NO_FILTER: Filters = { severity: null, kind: "all", fixable: false, search: "" };

function matches(finding: VulnerabilityFinding, filters: Filters): boolean {
  if (filters.severity !== null && finding.severity !== filters.severity) {
    return false;
  }
  if (filters.kind !== "all" && finding.kind !== filters.kind) {
    return false;
  }
  if (filters.fixable && finding.fixedVersion === null) {
    return false;
  }
  const search = filters.search.trim().toLowerCase();
  return (
    search === "" ||
    finding.id.toLowerCase().includes(search) ||
    finding.packageName.toLowerCase().includes(search) ||
    (finding.title?.toLowerCase().includes(search) ?? false)
  );
}

const findingKey = (finding: VulnerabilityFinding) =>
  [finding.id, finding.packageName, finding.installedVersion, finding.target, finding.packagePath].join("|");

/** One count per severity, each a button that keeps only that severity in the list. */
function SeverityTiles({
  scan,
  selected,
  onSelect,
}: {
  scan: ImageScanWithFindings;
  selected: VulnerabilitySeverity | null;
  onSelect: (severity: VulnerabilitySeverity | null) => void;
}) {
  const { t } = useTranslation("service-vulnerabilities");
  return (
    <div className="grid gap-2">
      <fieldset className="m-0 grid grid-cols-2 gap-2 border-0 p-0 sm:grid-cols-5">
        <legend className="sr-only">{t("summary.label")}</legend>
        {VULNERABILITY_SEVERITIES.map((severity) => {
          const count = scan.summary.bySeverity[severity];
          const pressed = selected === severity;
          return (
            <button
              key={severity}
              type="button"
              aria-pressed={pressed}
              disabled={count === 0 && !pressed}
              onClick={() => onSelect(pressed ? null : severity)}
              className={cn(
                "grid gap-0.5 rounded-sm border px-3 py-2 text-left transition-colors duration-[120ms] hover:bg-wash",
                "disabled:cursor-default disabled:hover:bg-transparent",
                "aria-pressed:border-ink aria-pressed:bg-wash",
              )}
            >
              <span className="flex items-center gap-1.5 text-xs text-muted">
                <SeverityMark severity={severity} />
                {t(`severity.${severity}`)}
              </span>
              <span className={cn("text-lg font-medium tabular-nums", count === 0 && "text-muted")}>
                {count}
              </span>
            </button>
          );
        })}
      </fieldset>
      <p className="text-sm text-muted">{t("summary.fixable", { count: scan.summary.fixable })}</p>
    </div>
  );
}

/** A long version, as Debian writes them, breaks after a "+" rather than push the next columns away. */
function Version({ children }: { children: string }) {
  return (children.match(/[^+]+\+?|\+/g) ?? []).map((part, index) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: the parts of a version have no identity of their own
    <Fragment key={index}>
      {index > 0 && <wbr />}
      {part}
    </Fragment>
  ));
}

/** What a finding without a fixed version is waiting for, in the vendor's terms when it gave any. */
function NoFix({ status }: { status: string | null }) {
  const { t } = useTranslation("service-vulnerabilities");
  return (
    <span className="font-sans text-muted">
      {status === null ? t("noFix") : t(`status.${status}`, { defaultValue: t("noFix") })}
    </span>
  );
}

function FindingRow({
  finding,
  action,
}: {
  finding: VulnerabilityFinding;
  action?: (finding: VulnerabilityFinding) => ReactNode;
}) {
  const { t } = useTranslation("service-vulnerabilities");
  const where =
    finding.kind === "os"
      ? finding.type === null
        ? t("systemPackage")
        : t("systemPackageOf", { type: finding.type })
      : [finding.type, finding.packagePath ?? finding.target].filter(Boolean).join(" · ");
  return (
    <TR>
      <TD className="py-2 align-top">
        <SeverityLabel severity={finding.severity} />
      </TD>
      <TD className="min-w-48 py-2 align-top">
        {finding.url === null ? (
          <span className="font-mono text-xs">{finding.id}</span>
        ) : (
          <a
            href={finding.url}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex items-center gap-1 font-mono text-xs underline underline-offset-2 hover:text-ink"
          >
            {finding.id}
            <ExternalLink aria-hidden="true" className="size-3" />
            <span className="sr-only">{t("opensElsewhere")}</span>
          </a>
        )}
        {finding.title !== null && (
          <p className="max-w-[52ch] text-xs text-muted [overflow-wrap:anywhere]">{finding.title}</p>
        )}
      </TD>
      <TD className="py-2 align-top">
        <span className="font-mono text-xs [overflow-wrap:anywhere]">{finding.packageName}</span>
        <p className="max-w-[26ch] truncate text-xs text-muted" title={where}>
          {where}
        </p>
      </TD>
      <TD mono className="py-2 align-top">
        <Version>{finding.installedVersion}</Version>
      </TD>
      <TD mono className="py-2 align-top">
        {finding.fixedVersion === null ? (
          <NoFix status={finding.status} />
        ) : (
          <Version>{finding.fixedVersion}</Version>
        )}
      </TD>
      <TD numeric className="py-2 align-top">
        {finding.score === null ? "--" : finding.score.toFixed(1)}
      </TD>
      {action !== undefined && <TD className="py-2 text-right align-top">{action(finding)}</TD>}
    </TR>
  );
}

/**
 * A scan's findings: how many of each severity, then the list, narrowed by the filters above it.
 * `action` adds what can be done about each one, at the end of its row.
 */
export function FindingsPanel({
  scan,
  action,
}: {
  scan: ImageScanWithFindings;
  action?: (finding: VulnerabilityFinding) => ReactNode;
}) {
  const { t } = useTranslation("service-vulnerabilities");
  const [filters, setFilters] = useState<Filters>(NO_FILTER);
  const [shown, setShown] = useState(PAGE);

  const filtered = useMemo(
    () => scan.findings.filter((finding) => matches(finding, filters)),
    [scan.findings, filters],
  );

  const update = (change: Partial<Filters>) => {
    setFilters((current) => ({ ...current, ...change }));
    setShown(PAGE);
  };

  if (scan.summary.total === 0) {
    return (
      <div className="flex items-start gap-3 rounded-sm border p-4">
        <Lamp state="running" decorative className="mt-1" />
        <div>
          <h3 className="font-medium">{t("clean.title")}</h3>
          <p className="max-w-[60ch] text-sm text-muted">{t("clean.description")}</p>
        </div>
      </div>
    );
  }

  const rows = filtered.slice(0, shown);
  const remaining = filtered.length - rows.length;

  return (
    <div className="grid gap-5">
      <SeverityTiles scan={scan} selected={filters.severity} onSelect={(severity) => update({ severity })} />

      <fieldset className="m-0 flex flex-wrap items-center gap-x-4 gap-y-3 border-0 p-0">
        <legend className="sr-only">{t("filters.label")}</legend>
        <Input
          type="search"
          value={filters.search}
          onChange={(event) => update({ search: event.currentTarget.value })}
          aria-label={t("filters.search")}
          placeholder={t("filters.search")}
          className="w-full sm:w-72"
        />
        <Segmented
          label={t("filters.kind")}
          value={filters.kind}
          onChange={(kind) => update({ kind })}
          options={(["all", "os", "library"] as const).map((value) => ({
            value,
            label: t(`filters.kinds.${value}`),
          }))}
        />
        <Checkbox
          label={t("filters.fixable")}
          checked={filters.fixable}
          onChange={(event) => update({ fixable: event.currentTarget.checked })}
        />
        <p className="text-sm text-muted tabular-nums" aria-live="polite">
          {t("filters.count", { shown: filtered.length, total: scan.findings.length })}
        </p>
      </fieldset>

      {filtered.length === 0 ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm text-muted">{t("filters.none")}</p>
          <Button size="sm" variant="ghost" onClick={() => update(NO_FILTER)}>
            {t("filters.clear")}
          </Button>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <Table aria-label={t("findings")} className="min-w-[760px]">
            <THead>
              <TR>
                <TH>{t("columns.severity")}</TH>
                <TH>{t("columns.vulnerability")}</TH>
                <TH>{t("columns.package")}</TH>
                <TH>{t("columns.installed")}</TH>
                <TH>{t("columns.fixed")}</TH>
                <TH numeric>{t("columns.score")}</TH>
                {action !== undefined && (
                  <TH className="text-right">
                    <span className="sr-only">{t("columns.actions")}</span>
                  </TH>
                )}
              </TR>
            </THead>
            <TBody>
              {rows.map((finding) => (
                <FindingRow key={findingKey(finding)} finding={finding} action={action} />
              ))}
            </TBody>
          </Table>
        </div>
      )}

      {remaining > 0 && (
        <div>
          <Button size="sm" onClick={() => setShown((current) => current + PAGE)}>
            {t("showMore", { count: Math.min(PAGE, remaining) })}
          </Button>
        </div>
      )}
    </div>
  );
}
