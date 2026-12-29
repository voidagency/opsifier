import type { ServiceSummary } from "@opsifier/contract";
import { useRouter } from "expo-router";
import { useI18n } from "../../i18n/I18nProvider";
import { formatRelative } from "../../lib/format";
import { useServer } from "../../state/ServerContext";
import { Muted, Row, StatusDot } from "../../ui/components";
import { routes } from "../../ui/navigation";
import { serviceTone } from "../../ui/tones";

/** One service in a list: its state, when it was deployed, and how many of its containers run. */
export function ServiceRow({ service, node }: { service: ServiceSummary; node?: string }) {
  const { server } = useServer();
  const { t, language } = useI18n();
  const router = useRouter();
  const subtitle = [
    t(`serviceStatus.${service.status}`),
    service.activeAction !== null
      ? t("projects.busy")
      : service.lastDeployedAt === null
        ? null
        : t("projects.deployed", { when: formatRelative(service.lastDeployedAt, language) }),
    node ?? null,
  ].filter((part) => part !== null);
  return (
    <Row
      title={service.name}
      subtitle={subtitle.join(" · ")}
      left={<StatusDot tone={service.activeAction !== null ? "busy" : serviceTone(service.status)} />}
      right={<Muted>{`${service.replicas.running}/${service.replicas.desired}`}</Muted>}
      onPress={() => router.push(routes.service(server.id, service.projectName, service.name))}
    />
  );
}
