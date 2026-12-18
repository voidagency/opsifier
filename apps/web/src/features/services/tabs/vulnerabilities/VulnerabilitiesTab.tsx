import {
  type ImageScan,
  type ImageScanWithFindings,
  KEPT_IMAGE_SCANS,
  MAX_VULNERABILITY_FINDINGS,
  type VulnerabilityFinding,
} from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ScanSearch, ScrollText } from "lucide-react";
import { type ReactNode, useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { systemInfoQuery } from "../../../../app/shell/systemInfo";
import { formatDateTime, formatRelativeTime } from "../../../../lib/format";
import { errorMessage } from "../../../../lib/forms";
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  FormBanner,
  MonoValue,
  SectionIntro,
  Skeleton,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  toast,
} from "../../../../ui";
import { useServiceWatch } from "../../../security/ServiceWatch";
import { useServiceParams } from "../../api";
import { LiveActionPanel, useActionLog, useLiveAction } from "../../LiveAction";
import {
  imageScanQuery,
  SCAN_ACTION_TYPE,
  vulnerabilitiesApi,
  vulnerabilitiesKey,
  vulnerabilitiesQuery,
} from "./api";
import { FindingsPanel } from "./FindingsPanel";
import { SeverityCounts } from "./Severity";

/** Docker's short form of an image ID: the first twelve characters of its digest. */
const shortImageId = (imageId: string) => imageId.replace(/^sha256:/, "").slice(0, 12);

const capitalized = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

const SCANS = [SCAN_ACTION_TYPE];

/** What was scanned and with what: the image, its system and the age of the database. */
function ScanFacts({ scan }: { scan: ImageScan }) {
  const { t, i18n } = useTranslation("service-vulnerabilities");
  const facts: Array<{ key: string; label: string; value: ReactNode }> = [
    { key: "scanned", label: t("meta.scanned"), value: formatDateTime(scan.scannedAt, i18n.language) },
    { key: "image", label: t("meta.image"), value: <MonoValue value={scan.image} truncate /> },
    { key: "id", label: t("meta.imageId"), value: <MonoValue value={shortImageId(scan.imageId)} /> },
  ];
  if (scan.os !== null) {
    facts.push({
      key: "system",
      label: t("meta.system"),
      value: `${capitalized(scan.os.family)} ${scan.os.name}`,
    });
  }
  facts.push(
    {
      key: "database",
      label: t("meta.database"),
      value: scan.databaseUpdatedAt === null ? "--" : formatDateTime(scan.databaseUpdatedAt, i18n.language),
    },
    { key: "scanner", label: t("meta.scanner"), value: `Trivy ${scan.scannerVersion}` },
  );
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-3 lg:grid-cols-6">
      {facts.map((fact) => (
        <div key={fact.key} className="min-w-0">
          <dt className="text-xs text-muted">{fact.label}</dt>
          <dd className="min-w-0">{fact.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** What a reader should know before trusting the list: each said once, above it. */
function ScanNotices({
  scan,
  runningImageId,
  latest,
}: {
  scan: ImageScanWithFindings;
  runningImageId: string | null;
  latest: boolean;
}) {
  const { t } = useTranslation("service-vulnerabilities");
  const notices: Array<{ key: string; tone: "info" | "warning"; text: string }> = [];
  if (scan.simulated) {
    notices.push({ key: "simulated", tone: "info", text: t("notices.simulated") });
  }
  if (latest && runningImageId !== null && runningImageId !== scan.imageId) {
    notices.push({ key: "outdated", tone: "warning", text: t("notices.outdated") });
  }
  if (scan.os?.endOfLife === true) {
    notices.push({
      key: "endOfLife",
      tone: "warning",
      text: t("notices.endOfLife", { name: `${capitalized(scan.os.family)} ${scan.os.name}` }),
    });
  }
  if (scan.javaSkipped) {
    notices.push({ key: "java", tone: "info", text: t("notices.javaSkipped") });
  }
  if (scan.omitted > 0) {
    notices.push({
      key: "omitted",
      tone: "info",
      text: t("notices.omitted", { count: scan.omitted, kept: MAX_VULNERABILITY_FINDINGS }),
    });
  }
  if (notices.length === 0) {
    return null;
  }
  return (
    <div className="grid gap-2">
      {notices.map((notice) => (
        <FormBanner key={notice.key} tone={notice.tone}>
          {notice.text}
        </FormBanner>
      ))}
    </div>
  );
}

function ScanView({
  scan,
  runningImageId,
  latest,
  findingAction,
}: {
  scan: ImageScanWithFindings;
  runningImageId: string | null;
  latest: boolean;
  findingAction?: (finding: VulnerabilityFinding) => ReactNode;
}) {
  return (
    <div className="grid gap-6">
      <ScanNotices scan={scan} runningImageId={runningImageId} latest={latest} />
      <ScanFacts scan={scan} />
      <FindingsPanel key={scan.id} scan={scan} action={findingAction} />
    </div>
  );
}

function ScanHistory({
  scans,
  shownId,
  onShow,
  onLog,
}: {
  scans: ImageScan[];
  shownId: string | null;
  onShow: (scan: ImageScan) => void;
  onLog: (actionId: string) => Promise<void>;
}) {
  const { t, i18n } = useTranslation("service-vulnerabilities");
  return (
    <section className="grid gap-4">
      <SectionIntro
        pictogram="activity"
        title={t("history.title")}
        description={t("history.description", { count: KEPT_IMAGE_SCANS })}
      />
      <div className="overflow-x-auto">
        <Table className="min-w-[640px]">
          <THead>
            <TR>
              <TH>{t("history.columns.when")}</TH>
              <TH>{t("history.columns.image")}</TH>
              <TH>{t("history.columns.findings")}</TH>
              <TH className="text-right">
                <span className="sr-only">{t("history.columns.actions")}</span>
              </TH>
            </TR>
          </THead>
          <TBody>
            {scans.map((scan) => (
              <TR key={scan.id}>
                <TD>
                  <span title={formatDateTime(scan.scannedAt, i18n.language)}>
                    {formatRelativeTime(scan.scannedAt, i18n.language)}
                  </span>
                </TD>
                <TD mono>{shortImageId(scan.imageId)}</TD>
                <TD>
                  <SeverityCounts summary={scan.summary} />
                </TD>
                <TD className="text-right">
                  <span className="inline-flex items-center justify-end gap-2">
                    {scan.id === shownId ? (
                      <Badge tone="accent">{t("history.shown")}</Badge>
                    ) : (
                      <Button size="sm" variant="ghost" onClick={() => onShow(scan)}>
                        {t("history.show")}
                      </Button>
                    )}
                    <Button
                      size="icon-sm"
                      aria-label={t("history.log")}
                      tooltip={t("history.log")}
                      disabledReason={scan.actionId === null ? t("history.noLog") : undefined}
                      onClick={() => (scan.actionId === null ? undefined : onLog(scan.actionId))}
                    >
                      <ScrollText aria-hidden="true" className="size-3.5" />
                    </Button>
                  </span>
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
      </div>
    </section>
  );
}

/**
 * The known vulnerabilities of the image a service runs. A scan reads the image on the server, with
 * the scanner shipped in the panel's image; the findings of the last few scans are kept.
 */
export function VulnerabilitiesTab() {
  const { t, i18n } = useTranslation(["service-vulnerabilities", "common"]);
  const { project, service } = useServiceParams();
  const queryClient = useQueryClient();
  const { data, isPending, isError, error, refetch } = useQuery(vulnerabilitiesQuery(project, service));
  const { data: system } = useQuery(systemInfoQuery);
  const watch = useServiceWatch(project, service);
  const { refresh: refreshWatch } = watch;
  const refresh = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: vulnerabilitiesKey(project, service) });
    await refreshWatch();
  }, [queryClient, project, service, refreshWatch]);
  const { live, run } = useLiveAction({ project, service, types: SCANS, onEnd: refresh });
  const { openLog, logDialog } = useActionLog();
  const [chosen, setChosen] = useState<string | null>(null);
  const past = useQuery({ ...imageScanQuery(project, service, chosen ?? ""), enabled: chosen !== null });

  const scan = async () => {
    try {
      const ended = await run(async () => {
        const action = await vulnerabilitiesApi.scan(project, service);
        setChosen(null);
        return action;
      });
      if (ended.status === "succeeded") {
        toast.success(t("scanned"));
      } else if (ended.status !== "cancelled") {
        toast.error(t("scanFailed"), ended.error ?? undefined);
      }
    } catch (failure) {
      toast.error(t("scanFailed"), errorMessage(failure, t));
    }
  };

  if (isPending) {
    return (
      <div className="grid max-w-[1100px] gap-3 px-4 py-6 md:px-6 lg:px-8">
        <Skeleton className="h-6 w-1/3" />
        <Skeleton className="h-16" />
        <Skeleton className="h-6" />
        <Skeleton className="h-6" />
      </div>
    );
  }

  if (isError) {
    return (
      <div className="px-4 py-6 md:px-6 lg:px-8">
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      </div>
    );
  }

  const intro = <SectionIntro pictogram="vulnerability" title={t("title")} description={t("description")} />;

  if (data.unavailable !== null) {
    return (
      <div className="grid max-w-[1100px] gap-6 px-4 py-6 md:px-6 lg:px-8">
        {intro}
        <EmptyState
          illustration={data.unavailable === "not_deployed" ? "no-deployments" : "not-found"}
          title={t(`unavailable.${data.unavailable}.title`)}
          description={t(`unavailable.${data.unavailable}.description`)}
        />
      </div>
    );
  }

  const scanButton = (
    <Button
      variant={data.latest === null ? "primary" : "secondary"}
      icon={<ScanSearch aria-hidden="true" className="size-4" />}
      disabledReason={live !== null ? t("busy") : undefined}
      onClick={scan}
    >
      {data.latest === null ? t("scan") : t("scanAgain")}
    </Button>
  );

  const latestId = data.latest?.id ?? null;
  const shownId = chosen ?? latestId;

  const shown = () => {
    if (chosen === null) {
      return data.latest === null ? null : (
        <ScanView
          scan={data.latest}
          runningImageId={data.runningImageId}
          latest
          findingAction={watch.findingAction}
        />
      );
    }
    const back = (
      <Button size="sm" variant="ghost" onClick={() => setChosen(null)}>
        {t("past.back")}
      </Button>
    );
    if (past.isPending) {
      return <Skeleton className="h-24" />;
    }
    if (past.isError) {
      return (
        <div className="grid justify-items-start gap-3">
          <ErrorState message={errorMessage(past.error, t)} onRetry={() => past.refetch()} />
          {back}
        </div>
      );
    }
    return (
      <div className="grid gap-4">
        <div className="flex flex-wrap items-center gap-3 rounded-sm border px-3 py-2 text-sm">
          <span>{t("past.notice", { when: formatDateTime(past.data.scannedAt, i18n.language) })}</span>
          {back}
        </div>
        <ScanView scan={past.data} runningImageId={data.runningImageId} latest={false} />
      </div>
    );
  };

  const repository = data.database.repository;
  const downloadedAt = data.database.downloadedAt;

  return (
    <div className="grid max-w-[1100px] gap-8 px-4 py-6 md:px-6 lg:px-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        {intro}
        {(data.latest !== null || live !== null) && scanButton}
      </div>

      {live !== null && <LiveActionPanel live={live} title={t("running.title")} />}

      {watch.panel}

      {data.latest === null && live === null ? (
        <EmptyState
          illustration="no-activity"
          title={t("empty.title")}
          description={t("empty.description")}
          action={scanButton}
        />
      ) : (
        shown()
      )}

      {data.scans.length > 0 && (
        <ScanHistory
          scans={data.scans}
          shownId={shownId}
          onShow={(picked) => setChosen(picked.id === latestId ? null : picked.id)}
          onLog={openLog}
        />
      )}

      {/* A simulated panel downloads nothing, so it has no database to speak of. */}
      {system?.simulated !== true && (
        <p className="text-sm text-muted">
          {downloadedAt === null
            ? t("database.never", { repository })
            : t("database.fetched", { repository, when: formatRelativeTime(downloadedAt, i18n.language) })}
        </p>
      )}

      {logDialog}
      {watch.dialog}
    </div>
  );
}
