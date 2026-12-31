import type { DeliveryEnvironment } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Badge, type BadgeTone, Tooltip } from "../../ui";
import { pipelineQuery } from "./api";

const TONES: Record<DeliveryEnvironment, BadgeTone> = { staging: "neutral", production: "accent" };

/** What a service is for, on its own pages. Nothing for one that nobody has said it of. */
export function EnvironmentTag({ project, service }: { project: string; service: string }) {
  const { t } = useTranslation("pipeline");
  const { data } = useQuery(pipelineQuery);
  const entry = data?.projects.find(({ projectName }) => projectName === project);
  const environment = entry?.production.includes(service)
    ? "production"
    : entry?.staging.includes(service)
      ? "staging"
      : null;
  return environment === null ? null : (
    <Tooltip content={t(`tag.${environment}`)}>
      <button type="button" className="inline-flex cursor-default rounded-sm">
        <Badge tone={TONES[environment]}>{t(`environments.${environment}`)}</Badge>
      </button>
    </Tooltip>
  );
}
