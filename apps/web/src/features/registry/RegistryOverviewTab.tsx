import { REGISTRY_TYPE, type RegistryOverview } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { formatBytes, formatDateTime, formatRelativeTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  Badge,
  ErrorState,
  FormBanner,
  GaugeBar,
  Lamp,
  MonoValue,
  type PictogramName,
  SectionIntro,
  Skeleton,
  type VisualState,
} from "../../ui";
import { LogsPanel } from "../service-runtime/LogsPanel";
import { serviceQuery, useServiceParams } from "../services/api";
import { ConnectionRow } from "../services/ConnectionRow";
import { NotesSection } from "../services/NotesSection";
import { ServiceNotice } from "../services/ServiceNotice";
import { copiesQuery, registryQuery } from "./api";
import { DownloadingCommands, SendingCommands } from "./Commands";
import { CopyNotice } from "./CopyNotice";
import { lampOf, nameIn, worstOf } from "./copies-values";

const LINK = "underline decoration-off underline-offset-4 hover:decoration-current";

const states: Record<RegistryOverview["state"], VisualState> = {
  answering: "running",
  starting: "progress",
  stopped: "stopped",
  unreachable: "failed",
};

/** What stands in the way, the worst first. Each says what to do about it. */
function Problems({ overview }: { overview: RegistryOverview }) {
  const { t } = useTranslation("registry");
  const { project, service } = useServiceParams();
  const { state, settings, disk, address, https, copyOf } = overview;
  // A copy has no address of its own.
  const unnamed = copyOf !== null ? null : address === null ? "address" : https ? null : "https";
  return (
    <>
      {disk === "missing" && (
        <FormBanner title={t("problems.disk.title")}>{t("problems.disk.what")}</FormBanner>
      )}
      {state === "unreachable" && (
        <FormBanner title={t("problems.silent.title")}>{t("problems.silent.what")}</FormBanner>
      )}
      {state === "answering" && settings === "pending" && (
        <FormBanner tone="warning" title={t("problems.settings.title")}>
          {t("problems.settings.what")}
        </FormBanner>
      )}
      {unnamed !== null && (
        <FormBanner tone="warning" title={t(`problems.${unnamed}.title`)}>
          {t(`problems.${unnamed}.what`)}{" "}
          <Link
            to="/projects/$project/registry/$service/domains"
            params={{ project, service }}
            className={LINK}
          >
            {t("problems.domains")}
          </Link>
        </FormBanner>
      )}
    </>
  );
}

function DiskUse({ overview }: { overview: RegistryOverview }) {
  const { t } = useTranslation("registry");
  const { usedBytes, freeBytes, disk } = overview;
  const known = usedBytes !== null && freeBytes !== null;
  const words = known
    ? t("overview.diskUse", {
        used: formatBytes(usedBytes),
        free: formatBytes(freeBytes),
      })
    : t("overview.unknown");
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {disk === "own" && <Badge>{t("overview.ownDisk")}</Badge>}
      <span className={known ? "tabular-nums" : "text-muted"}>{words}</span>
      <GaugeBar
        value={known ? usedBytes : null}
        max={known ? Math.max(1, usedBytes + freeBytes) : 1}
        label={t("overview.disk")}
        valueText={words}
        showValue={false}
        className="w-40"
      />
    </span>
  );
}

function Fact({
  lamp,
  pictogram,
  label,
  children,
}: {
  lamp?: ReactNode;
  pictogram: PictogramName;
  label: string;
  children: ReactNode;
}) {
  return (
    <ConnectionRow lamp={lamp} pictogram={pictogram} label={label}>
      <span className="text-sm">{children}</span>
    </ConnectionRow>
  );
}

/** Whether what it holds is anywhere else as well. */
function CopiesFact() {
  const { t } = useTranslation("registry");
  const { project, service } = useServiceParams();
  const { data } = useQuery(copiesQuery(project, service));
  const worst = data === undefined ? null : worstOf(data.copies);
  const count = data === undefined ? 0 : data.copies.length + data.hidden;
  return (
    <Fact pictogram="duplicate" label={t("overview.copies")}>
      {data === undefined ? (
        <span className="text-muted">{t("overview.unknown")}</span>
      ) : (
        <span className="flex flex-wrap items-center gap-x-3">
          {worst !== null && <Lamp state={lampOf[worst]} label={t(`copies.states.${worst}`)} showLabel />}
          <Link
            to="/projects/$project/registry/$service/copies"
            params={{ project, service }}
            className={LINK}
          >
            {count === 0 ? t("copies.none") : t("copies.count", { count })}
          </Link>
        </span>
      )}
    </Fact>
  );
}

/** How it is doing, where it answers, and what it holds. */
function Facts({ overview }: { overview: RegistryOverview }) {
  const { t, i18n } = useTranslation("registry");
  const { project, service } = useServiceParams();
  const { state, address, otherAddresses, images, lastPushedAt, accesses, copyOf } = overview;
  const params = { project, service };
  return (
    <div className="max-w-[900px] border-t">
      <Fact pictogram={REGISTRY_TYPE} label={t("overview.state")}>
        <Lamp state={states[state]} label={t(`overview.states.${state}`)} showLabel />
      </Fact>
      <Fact pictogram="domain" label={t("overview.address")}>
        {address === null ? (
          <span className="text-muted">
            {t(copyOf === null ? "overview.noAddress" : "overview.copyAddress")}
          </span>
        ) : (
          <span className="grid gap-0.5 sm:justify-items-end">
            {[address, ...otherAddresses].map((name) => (
              <MonoValue
                key={name}
                value={name}
                copy
                copyLabel={t("copy", { what: name })}
                truncate
                className="text-sm"
              />
            ))}
          </span>
        )}
      </Fact>
      <Fact pictogram="image" label={t("overview.images")}>
        {images === null ? (
          <span className="text-muted">{t("overview.unknown")}</span>
        ) : (
          <span className="flex flex-wrap items-baseline gap-x-3">
            {lastPushedAt !== null && (
              <span className="text-muted" title={formatDateTime(lastPushedAt, i18n.language)}>
                {t("overview.lastPush", { when: formatRelativeTime(lastPushedAt, i18n.language) })}
              </span>
            )}
            <Link to="/projects/$project/registry/$service/images" params={params} className={LINK}>
              {t("images.count", { count: images })}
            </Link>
          </span>
        )}
      </Fact>
      <Fact pictogram="access" label={t("overview.accesses")}>
        <Link to="/projects/$project/registry/$service/accesses" params={copyOf ?? params} className={LINK}>
          {copyOf !== null ? (
            t("overview.ofOriginal", { original: nameIn(project, copyOf) })
          ) : (
            <>
              {accesses.total === 0 ? t("overview.closed") : t("accesses.count", { count: accesses.total })}
              {accesses.ended > 0 && ` · ${t("accesses.endedCount", { count: accesses.ended })}`}
            </>
          )}
        </Link>
      </Fact>
      <Fact pictogram="disk" label={t("overview.disk")}>
        <DiskUse overview={overview} />
      </Fact>
      <Fact pictogram="backup" label={t("overview.backup")}>
        {t("overview.notBackedUp")}
      </Fact>
      {copyOf === null && <CopiesFact />}
    </div>
  );
}

/** Whether it answers, what it holds and what is left, then how to use it and what it says. */
export function RegistryOverviewTab() {
  const { t } = useTranslation(["registry", "common"]);
  const { project, service } = useServiceParams();
  const { data: detail } = useQuery(serviceQuery(project, service));
  const { data: overview, isError, error, refetch } = useQuery(registryQuery(project, service));

  if (detail === undefined) {
    return null;
  }

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-px">
      <ServiceNotice detail={detail} />
      <section className="grid grid-cols-[minmax(0,1fr)] gap-4 border-b px-4 py-6 md:px-6 lg:px-8">
        {overview !== undefined ? (
          <>
            {overview.copyOf !== null && <CopyNotice copyOf={overview.copyOf} />}
            <Problems overview={overview} />
            <Facts overview={overview} />
          </>
        ) : isError ? (
          <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
        ) : (
          <Skeleton className="h-40 max-w-[900px]" />
        )}
      </section>
      {overview !== undefined && overview.address !== null && (
        <section className="grid grid-cols-[minmax(0,1fr)] gap-4 border-b px-4 py-6 md:px-6 lg:px-8">
          <SectionIntro pictogram="console" title={t("use.title")} description={t("use.description")} />
          {overview.accesses.total === 0 && (
            <FormBanner tone="info">
              {t("use.closed")}{" "}
              <Link
                to="/projects/$project/registry/$service/accesses"
                params={{ project, service }}
                className={LINK}
              >
                {t("images.empty.give")}
              </Link>
            </FormBanner>
          )}
          <div className="grid max-w-[1100px] gap-x-8 gap-y-5 lg:grid-cols-2">
            <SendingCommands address={overview.address} />
            <DownloadingCommands address={overview.address} />
          </div>
        </section>
      )}
      <NotesSection detail={detail} />
      <section className="px-4 py-6 md:px-6 lg:px-8">
        <LogsPanel project={project} service={service} />
      </section>
    </div>
  );
}
