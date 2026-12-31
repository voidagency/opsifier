import { howMuchWasRead, type ProjectWatch, type WatchedService } from "@opsifier/contract";
import { useRouter } from "expo-router";
import { type Translate, useI18n } from "../../i18n/I18nProvider";
import type { Language } from "../../i18n/translate";
import { formatMoment, formatRelative } from "../../lib/format";
import { useServer } from "../../state/ServerContext";
import { useCall, useFollowAction, useMay, useServerQuery } from "../../state/use-server-query";
import { Banner, Button, Muted, Row, Section, Separator, StatusDot } from "../../ui/components";
import { QueryPart } from "../../ui/kit/QueryPart";
import { PulledScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { routes } from "../../ui/navigation";
import type { Tone } from "../../ui/theme";

export const SEVERITIES = ["critical", "high", "medium", "low", "unknown"] as const;

export const severityTone: Record<(typeof SEVERITIES)[number], Tone> = {
  critical: "bad",
  high: "bad",
  medium: "busy",
  low: "off",
  unknown: "off",
};

const STATES = { never: "never", left_out: "leftOut", unknown: "unknown" } as const;

/** Whether anything ever looked at a service. A panel that does not say leaves it out. */
function stateText(
  t: Translate,
  language: Language,
  service: WatchedService | undefined,
): string | undefined {
  if (service === undefined) {
    return undefined;
  }
  return service.state === "read"
    ? t("project.security.state.read", { when: formatRelative(service.readAt ?? "", language) })
    : t(`project.security.state.${STATES[service.state]}`);
}

function titleOf(t: Translate, watch: ProjectWatch): string {
  if (watch.open.total > 0) {
    return t("project.security.open", { count: watch.open.total });
  }
  const read = howMuchWasRead([watch]);
  return t(
    read === "nothing"
      ? "project.security.unread"
      : read === "some"
        ? "project.security.noneSoFar"
        : "project.security.none",
  );
}

/** The servers whose services nobody could speak for just now. */
const silentServers = ({ services = [] }: ProjectWatch): string[] => [
  ...new Set(services.flatMap(({ state, node }) => (state === "unknown" && node !== null ? [node] : []))),
];

/** The known vulnerabilities of a project's images, and the last look at them. */
export function SecurityPage({ project }: { project: string }) {
  const { t, language } = useI18n();
  const { server } = useServer();
  const router = useRouter();
  const may = useMay();
  const follow = useFollowAction();
  const watch = useServerQuery(["project-security", project], (api) => api.watch.project(project));
  const services = useServerQuery(["project", project], (api) => api.project(project));
  const look = useCall((api) => api.watch.survey(project), {
    refresh: [["project-security", project]],
    onDone: ({ action }) => follow(action),
  });
  return (
    <PulledScreen queries={[watch, services]}>
      <Muted>{t("project.security.lead")}</Muted>
      <QueryPart query={watch}>
        {(data) => {
          const { open, watched, ephemeral, lastSurvey, nextAt } = data;
          const silent = silentServers(data);
          return (
            <>
              {watched ? null : <Banner tone="off" text={t("project.security.unwatched")} />}
              {watched && ephemeral ? <Banner tone="off" text={t("project.security.ephemeral")} /> : null}
              {silent.length === 0 ? null : (
                <Banner
                  tone="busy"
                  text={t("panel.security.silent", { count: silent.length, servers: silent.join(", ") })}
                />
              )}
              <Section
                title={titleOf(t, data)}
                footer={
                  [
                    open.newThisWeek > 0 ? t("project.security.fresh", { count: open.newThisWeek }) : null,
                    open.excepted > 0 ? t("project.security.excepted", { count: open.excepted }) : null,
                  ]
                    .filter((part) => part !== null)
                    .join(" · ") || undefined
                }
              >
                <Rows items={SEVERITIES.filter((severity) => open.counts[severity] > 0)} keyOf={(one) => one}>
                  {(severity) => (
                    <Row
                      title={t(`project.security.${severity}`)}
                      left={<StatusDot tone={severityTone[severity]} />}
                      right={<Muted>{String(open.counts[severity])}</Muted>}
                    />
                  )}
                </Rows>
                {open.total === 0 ? null : <Separator />}
                <Row
                  title={t("project.security.last")}
                  subtitle={
                    lastSurvey === null
                      ? t("project.security.never")
                      : `${formatMoment(lastSurvey.finishedAt ?? lastSurvey.startedAt, language)} · ${t(
                          "project.security.changes",
                          { fresh: lastSurvey.new, fixed: lastSurvey.fixed },
                        )}`
                  }
                />
                {nextAt === null ? null : (
                  <>
                    <Separator />
                    <Row title={t("project.security.next")} subtitle={formatMoment(nextAt, language)} />
                  </>
                )}
              </Section>
              {may("startSurvey", project) ? (
                <Button
                  label={t("project.security.look")}
                  loading={look.isPending}
                  onPress={() => look.mutate(undefined)}
                />
              ) : null}
            </>
          );
        }}
      </QueryPart>
      <Section title={t("project.security.perService")}>
        <QueryPart query={services}>
          {(data) => (
            <Rows items={data.services} keyOf={(service) => service.name} empty={t("project.empty")}>
              {(service) => (
                <Row
                  title={service.name}
                  subtitle={stateText(
                    t,
                    language,
                    watch.data?.services?.find(({ serviceName }) => serviceName === service.name),
                  )}
                  onPress={() =>
                    router.push(routes.servicePage(server.id, project, service.name, "vulnerabilities"))
                  }
                />
              )}
            </Rows>
          )}
        </QueryPart>
      </Section>
    </PulledScreen>
  );
}
