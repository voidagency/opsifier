import type { ProjectWatch } from "@opsifier/contract";
import { useRouter } from "expo-router";
import { type Translate, useI18n } from "../../i18n/I18nProvider";
import { formatRelative } from "../../lib/format";
import { useServer } from "../../state/ServerContext";
import { useServerQuery } from "../../state/use-server-query";
import { Banner, Muted, Row, Section, StatusDot } from "../../ui/components";
import { QueryScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { routes } from "../../ui/navigation";
import type { Tone } from "../../ui/theme";
import { SEVERITIES, severityTone } from "../project/SecurityPage";

/** The worst first: what a person has to look at is on top. */
export function worstFirst(projects: readonly ProjectWatch[]): ProjectWatch[] {
  return [...projects].sort(
    (a, b) =>
      b.open.counts.critical - a.open.counts.critical ||
      b.open.counts.high - a.open.counts.high ||
      b.open.total - a.open.total ||
      a.projectName.localeCompare(b.projectName),
  );
}

const toneOf = ({ open }: ProjectWatch): Tone =>
  open.counts.critical > 0 || open.counts.high > 0 ? "bad" : open.total > 0 ? "busy" : "ok";

/** « 1 critical, 2 high »: what is left out when there is none of it. */
function openText(t: Translate, { open }: ProjectWatch): string {
  const { critical, high } = open.counts;
  const parts = [
    critical === 0 ? null : t("panel.security.critical", { count: critical }),
    high === 0 ? null : t("panel.security.high", { count: high }),
    critical + high > 0 || open.total === 0 ? null : t("panel.security.lesser", { count: open.total }),
  ].filter((part) => part !== null);
  return parts.length === 0 ? t("panel.security.clean") : parts.join(", ");
}

/** What the security watch found in every project. */
export function WatchPage() {
  const { t, language } = useI18n();
  const { server } = useServer();
  const router = useRouter();
  const overview = useServerQuery(["security-overview"], (api) => api.watch.overview());
  return (
    <QueryScreen query={overview}>
      {({ settings, open, running, heldBack, projects }) => (
        <>
          <Muted>
            {[
              t("panel.security.lead"),
              settings.enabled
                ? t("panel.security.schedule", { start: settings.windowStart, end: settings.windowEnd })
                : null,
            ]
              .filter((part) => part !== null)
              .join(" ")}
          </Muted>
          {settings.enabled ? null : <Banner tone="busy" text={t("panel.security.off")} />}
          {heldBack === null ? null : (
            <Banner tone="busy" text={t("panel.security.held", { reason: heldBack })} />
          )}
          {running === null ? null : (
            <Banner tone="busy" text={t("panel.security.running", { project: running.projectName })} />
          )}
          <Section
            title={
              open.total === 0
                ? t("project.security.none")
                : t("project.security.open", { count: open.total })
            }
            footer={
              open.newThisWeek > 0 ? t("project.security.fresh", { count: open.newThisWeek }) : undefined
            }
          >
            <Rows
              items={SEVERITIES.filter((severity) => open.counts[severity] > 0)}
              keyOf={(one) => one}
              empty={t("panel.security.clean")}
            >
              {(severity) => (
                <Row
                  title={t(`project.security.${severity}`)}
                  left={<StatusDot tone={severityTone[severity]} />}
                  right={<Muted>{String(open.counts[severity])}</Muted>}
                />
              )}
            </Rows>
          </Section>
          <Section title={t("panel.security.projects")}>
            <Rows items={worstFirst(projects)} keyOf={(one) => one.projectName}>
              {(one) => (
                <Row
                  title={one.projectName}
                  subtitle={[
                    openText(t, one),
                    one.surveyedAt === null
                      ? t("panel.security.never")
                      : t("panel.security.last", { when: formatRelative(one.surveyedAt, language) }),
                    one.watched ? null : t("panel.security.left"),
                  ]
                    .filter((part) => part !== null)
                    .join(" · ")}
                  left={<StatusDot tone={toneOf(one)} />}
                  right={one.open.total === 0 ? undefined : <Muted>{String(one.open.total)}</Muted>}
                  onPress={() => router.push(routes.projectPage(server.id, one.projectName, "security"))}
                />
              )}
            </Rows>
          </Section>
        </>
      )}
    </QueryScreen>
  );
}
