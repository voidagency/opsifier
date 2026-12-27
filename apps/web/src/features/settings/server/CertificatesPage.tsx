import type { Certificate, CertificateState } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FileInput, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../../lib/format";
import { errorMessage } from "../../../lib/forms";
import {
  Badge,
  Button,
  ConfirmDialog,
  countStates,
  EmptyState,
  ErrorState,
  GaugeBar,
  HealthSummary,
  Lamp,
  MonoValue,
  Pictogram,
  Skeleton,
  Tooltip,
  toast,
  type VisualState,
} from "../../../ui";
import { keyOn, useServerNode } from "../../nodes/chosen";
import { ServerScope } from "../../nodes/ServerScope";
import { certificatesQuery, removeCertificate } from "./api";
import { ImportCertificateDialog } from "./ImportCertificateDialog";

const certStates: Record<CertificateState, VisualState> = {
  valid: "running",
  expiring: "degraded",
  expired: "failed",
  unreadable: "unknown",
};

const DAY_MS = 86_400_000;
/** The longest a certificate from Let's Encrypt lasts. */
const FULL_LIFE_DAYS = 90;
/** With this many days left, one that renews itself should have, and one that doesn't is due. */
const DUE_DAYS = { busy: 30, bad: 10 } as const;

/** How many days a full bar stands for. One that was imported lasts as long as it says. */
function lifeOf({ imported, notBefore, notAfter }: Certificate): number {
  return imported && notBefore !== null && notAfter !== null
    ? Math.max(DUE_DAYS.busy, (Date.parse(notAfter) - Date.parse(notBefore)) / DAY_MS)
    : FULL_LIFE_DAYS;
}

function daysLeft(certificate: Certificate): number | null {
  return certificate.notAfter === null
    ? null
    : Math.max(0, (Date.parse(certificate.notAfter) - Date.now()) / DAY_MS);
}

function CertificateRow({ certificate, onRemove }: { certificate: Certificate; onRemove: () => void }) {
  const { t, i18n } = useTranslation("settings-certificates");
  const { imported, handed, notBefore } = certificate;
  const life = lifeOf(certificate);
  const about = [
    certificate.issuer ?? t("unknownIssuer"),
    ...(imported || handed ? [] : [certificate.resolver]),
    ...(notBefore !== null && Date.parse(notBefore) > Date.now()
      ? [t("startsOn", { date: formatDateTime(notBefore, i18n.language) })]
      : []),
    ...(certificate.sans.length > 0 ? [certificate.sans.join(", ")] : []),
  ];
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 border-b py-2.5 last:border-b-0">
      <span className="inline-flex items-center gap-1.5 text-muted">
        <Pictogram name="certificate" size={16} />
        <Lamp state={certStates[certificate.state]} label={t(`state.${certificate.state}`)} />
      </span>
      <div className="grid min-w-0 gap-1 lg:grid-cols-[minmax(0,1fr)_19rem] lg:items-center lg:gap-4">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <MonoValue value={certificate.domain} className="block min-w-0 truncate text-sm" />
            {imported && <Badge className="shrink-0">{t("imported")}</Badge>}
            {handed && <Badge className="shrink-0">{t("handed")}</Badge>}
          </p>
          <p className="truncate text-xs text-muted">{about.join(" · ")}</p>
        </div>
        <GaugeBar
          value={daysLeft(certificate)}
          max={life}
          thresholds={{ busy: DUE_DAYS.busy / life, bad: DUE_DAYS.bad / life }}
          label={t("expiry")}
          display={
            certificate.notAfter === null ? undefined : formatDateTime(certificate.notAfter, i18n.language)
          }
        />
      </div>
      <Tooltip content={t("remove")}>
        <Button size="icon" variant="ghost" aria-label={t("remove")} onClick={onRemove}>
          <Trash2 aria-hidden="true" className="size-4" />
        </Button>
      </Tooltip>
    </li>
  );
}

/** What the proxy actually holds: what it asked for by itself, and what an administrator imported. */
export function CertificatesPage() {
  const { t } = useTranslation(["settings-certificates", "common"]);
  const queryClient = useQueryClient();
  const node = useServerNode();
  const { data, isPending, isError, error, refetch } = useQuery(certificatesQuery(node));
  const [filter, setFilter] = useState<VisualState | null>(null);
  const [removing, setRemoving] = useState<Certificate | null>(null);
  const [importing, setImporting] = useState(false);

  const certificates = data?.certificates ?? [];
  const counts = useMemo(
    () => countStates(certificates.map((item) => certStates[item.state])),
    [certificates],
  );
  const shown =
    filter === null ? certificates : certificates.filter((item) => certStates[item.state] === filter);

  const remove = async () => {
    if (removing === null) {
      return false;
    }
    await removeCertificate(node, removing.id, removing.domain);
    await queryClient.invalidateQueries({ queryKey: keyOn(node, ["certificates"]) });
    void queryClient.invalidateQueries({ queryKey: ["domains"] });
    toast.success(t(removing.imported || removing.handed ? "removedImported" : "removed"));
    return true;
  };

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-5 px-4 py-6 md:px-6 lg:px-8">
      <ServerScope />
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-[60ch]">
          <h2 className="text-md font-medium">{t("title")}</h2>
          <p className="mt-1 text-sm text-muted">{t("description")}</p>
        </div>
        <Button icon={<FileInput aria-hidden="true" className="size-4" />} onClick={() => setImporting(true)}>
          {t("import.action")}
        </Button>
      </div>
      {isPending ? (
        <Skeleton className="h-24" />
      ) : isError ? (
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      ) : certificates.length === 0 ? (
        <EmptyState illustration="no-domains" title={t("emptyTitle")} description={t("emptyDescription")} />
      ) : (
        <>
          <HealthSummary counts={counts} selected={filter} onSelect={setFilter} />
          <ul className="border-t">
            {shown.map((certificate) => (
              <CertificateRow
                key={certificate.id}
                certificate={certificate}
                onRemove={() => setRemoving(certificate)}
              />
            ))}
          </ul>
        </>
      )}
      {importing && <ImportCertificateDialog node={node} onClose={() => setImporting(false)} />}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={t("removeTitle")}
        description={t(
          removing?.imported || removing?.handed ? "removeImportedDescription" : "removeDescription",
        )}
        confirmLabel={t("remove")}
        confirmText={removing?.domain}
        onConfirm={remove}
      />
    </div>
  );
}
