import { MAIN_NODE, type ManagedNode } from "@opsifier/contract";
import { useRouter } from "expo-router";
import { Fragment } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { useServer } from "../../state/ServerContext";
import { useServerQuery } from "../../state/use-server-query";
import { Muted, Row, Section, Separator, StatusDot } from "../../ui/components";
import { routes, useScreenFocused } from "../../ui/navigation";
import { useServers } from "../nodes/servers";
import { ServerFigures } from "./ServerFigures";

/** What each server has left, one under the other, for a panel that manages several. */
export function ServersGlance({ nodes }: { nodes: readonly ManagedNode[] }) {
  const { t } = useI18n();
  const { nameOf } = useServers();
  return (
    <Section title={t("overview.resources")}>
      <Glance name={nameOf(MAIN_NODE)} node={null} />
      {nodes.map((node) => (
        <Fragment key={node.id}>
          <Separator />
          <Glance name={node.name} node={node} />
        </Fragment>
      ))}
    </Section>
  );
}

function Glance({ name, node }: { name: string; node: ManagedNode | null }) {
  const { t } = useI18n();
  const { server } = useServer();
  const router = useRouter();
  const focused = useScreenFocused();
  const answers = node === null || node.status === "connected";
  const metrics = useServerQuery(
    ["one-server", node?.name ?? MAIN_NODE, "system"],
    (api) => (node === null ? api.server.system() : api.server.on(node.name).system()),
    { enabled: answers, refetchInterval: focused ? 15_000 : false },
  );
  return (
    <>
      <Row
        title={name}
        left={<StatusDot tone={answers ? "ok" : node.status === "connecting" ? "busy" : "bad"} />}
        right={answers ? undefined : <Muted>{t(`panel.servers.status.${node.status}`)}</Muted>}
        onPress={() =>
          router.push(
            answers
              ? routes.serverPage(server.id, "figures", node?.name)
              : routes.serverPage(server.id, "servers"),
          )
        }
      />
      {answers ? <ServerFigures metrics={metrics.data} /> : null}
    </>
  );
}
