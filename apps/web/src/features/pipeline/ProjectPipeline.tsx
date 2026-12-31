import type {
  DeliveryEnvironment,
  ProjectPipeline as Pipeline,
  PipelineRefusal,
  PipelineService,
} from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import { Button, ErrorState, FormBanner, Select, Skeleton, Switch, toast } from "../../ui";
import { useFollowedAction } from "../activity/FollowedAction";
import { useServerName } from "../nodes/servers";
import { pipelineApi, projectPipelineQuery, refreshPipeline } from "./api";

/** What the list of choices calls a service that nobody has said anything of. */
const UNSAID = "unsaid";

/** What holds back the project as a whole, which is said once above its services. */
const OF_THE_PROJECT = new Set<PipelineRefusal>(["automation_off", "quiet_hours", "deployment_under_way"]);

function ServiceLine({
  service,
  administrator,
  besideProduction,
  onDeclare,
}: {
  service: PipelineService;
  administrator: boolean;
  /** Something else of the project is in production: what nobody has spoken for is then kept as well. */
  besideProduction: boolean;
  onDeclare: (environment: DeliveryEnvironment | null) => void;
}) {
  const { t } = useTranslation("pipeline");
  const nameOf = useServerName();
  const { serviceName, node, environment, image, refusals } = service;
  const own = refusals.filter((code) => !OF_THE_PROJECT.has(code));
  const said = environment === null ? t("environments.unsaid") : t(`environments.${environment}`);
  return (
    <li className="grid gap-x-4 gap-y-1.5 border-b py-3 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_12rem]">
      <div className="min-w-0">
        <p className="flex flex-wrap items-baseline gap-x-2">
          <span className="font-mono text-sm">{serviceName}</span>
          {node !== null && <span className="text-xs text-muted">{nameOf(node)}</span>}
        </p>
        {own.length === 0 ? (
          <p className="text-xs text-muted">
            {t(refusals.includes("automation_off") ? "project.reachable" : "project.open")}
          </p>
        ) : (
          own.map((code) => (
            <p key={code} className="text-xs text-muted">
              {t(
                code === "environment_not_set" && besideProduction
                  ? "project.besideProduction"
                  : `refusals.${code}`,
              )}
            </p>
          ))
        )}
        {environment === "staging" && !refusals.includes("server_unreachable") && (
          <p className="text-xs text-muted">
            {image === null ? t("project.imageElsewhere") : t("project.image", { image })}
          </p>
        )}
      </div>
      {administrator ? (
        <Select
          size="sm"
          aria-label={t("project.environmentOf", { service: serviceName })}
          value={environment ?? UNSAID}
          onValueChange={(value) => onDeclare(value === UNSAID ? null : (value as DeliveryEnvironment))}
          options={[
            { value: UNSAID, label: t("environments.unsaid") },
            { value: "staging", label: t("environments.staging") },
            { value: "production", label: t("environments.production") },
          ]}
        />
      ) : (
        <span className="text-xs">{said}</span>
      )}
    </li>
  );
}

/** Why nothing goes on by itself here, the first reason there is. */
function Held({ pipeline, administrator }: { pipeline: Pipeline; administrator: boolean }) {
  const { t, i18n } = useTranslation("pipeline");
  const { follow, dialog } = useFollowedAction();
  const { stop, on, panelOn, quietNow, services } = pipeline;
  if (stop !== null) {
    const { actionId } = stop;
    return (
      <FormBanner tone="warning" title={t("project.stoppedTitle")}>
        <p>
          {t(`stops.${stop.reason}`, {
            service: stop.serviceName,
            when: formatDateTime(stop.at, i18n.language),
          })}
        </p>
        {actionId !== null && (
          <button
            type="button"
            onClick={() => follow(actionId)}
            className="mt-1 text-ink underline underline-offset-2"
          >
            {t("project.whatHappened")}
          </button>
        )}
        {dialog}
      </FormBanner>
    );
  }
  if (on && !panelOn) {
    return (
      <FormBanner tone="info" title={t("project.panelOffTitle")}>
        {administrator ? (
          <Link to="/settings/server/pipelines" className="text-ink underline underline-offset-2">
            {t("project.panelOff")}
          </Link>
        ) : (
          t("project.panelOffMember")
        )}
      </FormBanner>
    );
  }
  const isBusy = services.some(({ refusals }) => refusals.includes("deployment_under_way"));
  return on && (quietNow || isBusy) ? (
    <FormBanner tone="info">{t(quietNow ? "project.quietNow" : "project.underWay")}</FormBanner>
  ) : null;
}

/**
 * What a delivery pipeline may do in a project: the switch, what each service is for, and what holds it back.
 * Everyone who sees the project reads it, and only an administrator changes it.
 */
export function ProjectPipeline({ project, administrator }: { project: string; administrator: boolean }) {
  const { t, i18n } = useTranslation(["pipeline", "common"]);
  const queryClient = useQueryClient();
  const { data, isPending, isError, error, refetch } = useQuery(projectPipelineQuery(project));
  const [banner, setBanner] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  if (isPending) {
    return <Skeleton className="h-32" />;
  }
  if (isError) {
    return <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />;
  }

  const change = async (call: () => Promise<Pipeline>, said: string) => {
    setBanner(null);
    setPending(true);
    try {
      queryClient.setQueryData(projectPipelineQuery(project).queryKey, await call());
      await refreshPipeline(queryClient);
      toast.success(said);
    } catch (failure) {
      setBanner(errorMessage(failure, t));
    } finally {
      setPending(false);
    }
  };
  const hasProduction = data.services.some(({ environment }) => environment === "production");
  const turn = (on: boolean) =>
    change(() => pipelineApi.turn(project, on), t(on ? "project.turnedOn" : "project.turnedOff"));

  return (
    <div className="grid gap-4">
      {banner !== null && <FormBanner>{banner}</FormBanner>}
      <Held pipeline={data} administrator={administrator} />
      {administrator ? (
        <div className="flex flex-wrap items-start justify-between gap-3">
          <Switch
            label={t("project.switch")}
            hint={t("project.switchHint")}
            checked={data.on}
            disabled={pending}
            onCheckedChange={(on) => void turn(on)}
          />
          {data.stop !== null && (
            <Button size="sm" pending={pending} onClick={() => void turn(true)}>
              {t("project.lookedAt")}
            </Button>
          )}
        </div>
      ) : (
        <p className="text-sm">{t(data.on ? "project.isOn" : "project.isOff")}</p>
      )}
      {data.changedBy !== null && data.changedAt !== null && (
        <p className="text-xs text-muted">
          {t("changed", { by: data.changedBy, when: formatDateTime(data.changedAt, i18n.language) })}
        </p>
      )}
      <div>
        <h3 className="text-sm font-medium">{t("project.services")}</h3>
        <p className="mt-0.5 text-xs text-muted">{t("project.servicesHint")}</p>
        {data.services.length === 0 ? (
          <p className="mt-3 text-sm text-muted">{t("project.noService")}</p>
        ) : (
          <ul aria-label={t("project.services")} className="mt-1">
            {data.services.map((service) => (
              <ServiceLine
                key={service.serviceName}
                service={service}
                administrator={administrator}
                besideProduction={hasProduction}
                onDeclare={(environment) =>
                  void change(
                    () => pipelineApi.declare(project, service.serviceName, environment),
                    t("project.declared", { service: service.serviceName }),
                  )
                }
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
