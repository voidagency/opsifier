import type { ServiceDetail } from "@opsifier/contract";
import { Pencil } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Lamp, PageHeader, Pictogram, Tooltip, WakeStrip } from "../../ui";
import { NodeTag } from "../nodes/NodeTag";
import { EnvironmentTag } from "../pipeline/EnvironmentTag";
import { MetricsRow } from "../service-runtime/MetricsRow";
import { SectionPages, SectionTabs } from "./SectionNav";
import { RuntimeNotice, ServiceFlags } from "./ServiceNotice";
import { ReplicaPips } from "./ServiceRow";
import { servicePictogram, serviceState, serviceStateLabel, serviceTypeLabel } from "./serviceState";

export interface ServiceHeaderProps {
  project: string;
  service: string;
  detail: ServiceDetail;
  toolbar: ReactNode;
  onRename: () => void;
}

/** What a service is and how it is doing, before anyone reads a word: the frame of every service tab. */
export function ServiceHeader({ project, service, detail, toolbar, onRename }: ServiceHeaderProps) {
  const { t } = useTranslation(["services", "visual", "activity", "nodes"]);
  const typeLabel = serviceTypeLabel(detail.type, t);

  return (
    <>
      <PageHeader
        leading={<Lamp state={serviceState(detail)} size="xl" decorative className="mt-1" />}
        title={
          <span className="inline-flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <span title={typeLabel} className="inline-flex text-muted">
              <Pictogram name={servicePictogram(detail.type)} size={24} label={typeLabel} />
            </span>
            <span className="font-mono">{service}</span>
            <Tooltip content={t("rename.open")}>
              <button
                type="button"
                aria-label={t("rename.open")}
                onClick={onRename}
                className="flex size-7 items-center justify-center rounded-sm text-muted hover:bg-wash hover:text-ink"
              >
                <Pencil aria-hidden="true" className="size-3.5" />
              </button>
            </Tooltip>
          </span>
        }
        description={
          <span data-tour="service-state" className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-sm font-medium text-ink">{serviceStateLabel(detail, t)}</span>
            <ReplicaPips {...detail.replicas} />
            <WakeStrip outcomes={detail.wake} label={t("rows.wakeLabel", { count: detail.wake.length })} />
            <NodeTag node={detail.node} staleSince={detail.staleSince} />
            <EnvironmentTag project={project} service={service} />
            <ServiceFlags detail={detail} />
          </span>
        }
        actions={toolbar}
      >
        <RuntimeNotice detail={detail} />
        <MetricsRow key={`${project}/${service}`} project={project} service={service} />
        <SectionTabs project={project} service={service} type={detail.type} />
      </PageHeader>
      <SectionPages project={project} service={service} type={detail.type} />
    </>
  );
}
