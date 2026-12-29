import { MAIN_NODE, type ManagedNode } from "@opsifier/contract";
import { useRouter } from "expo-router";
import { View } from "react-native";
import { type Translate, useI18n } from "../../i18n/I18nProvider";
import { formatBytes, formatRelative } from "../../lib/format";
import { useServer } from "../../state/ServerContext";
import { useCall, useFollowAction, useMay, useServerQuery } from "../../state/use-server-query";
import { Banner, Button, Muted, Row, Section, StatusDot } from "../../ui/components";
import { confirm } from "../../ui/kit/menu";
import { QueryScreen } from "../../ui/kit/QueryScreen";
import { routes, useScreenFocused } from "../../ui/navigation";
import { space, type Tone } from "../../ui/theme";
import { ServerFigures } from "./ServerFigures";

const TONES: Record<ManagedNode["status"], Tone> = {
  waiting: "off",
  connecting: "busy",
  connected: "ok",
  unreachable: "bad",
  blocked: "bad",
};

/** Every server of the panel: whether it answers, what it has left, and the version it runs. */
export function ServersPage() {
  const { t } = useI18n();
  const nodes = useServerQuery(["nodes"], (api) => api.nodes(), { refetchInterval: 15_000 });
  return (
    <QueryScreen query={nodes}>
      {({ main, nodes: others }) => (
        <>
          <Muted>{t("panel.servers.lead")}</Muted>
          <OneServer
            name={main.label ?? t("nodes.main")}
            node={null}
            about={[
              main.label === null ? null : t("panel.servers.main"),
              main.place,
              t("panel.servers.services", { count: main.services }),
              main.closed ? t("panel.servers.closed") : null,
            ]}
          />
          {others.map((node) => (
            <OneServer
              key={node.id}
              name={node.name}
              node={node}
              about={[
                node.place,
                t("panel.servers.services", { count: node.services }),
                node.closed ? t("panel.servers.closed") : null,
              ]}
            />
          ))}
        </>
      )}
    </QueryScreen>
  );
}

function OneServer({
  name,
  node,
  about,
}: {
  name: string;
  /** Null for the panel's own server. */
  node: ManagedNode | null;
  about: readonly (string | null)[];
}) {
  const { t, language } = useI18n();
  const { server } = useServer();
  const router = useRouter();
  const may = useMay();
  const focused = useScreenFocused();
  const answers = node === null || node.status === "connected";
  const metrics = useServerQuery(
    ["one-server", node?.name ?? MAIN_NODE, "system"],
    (api) => (node === null ? api.server.system() : api.server.on(node.name).system()),
    { enabled: answers && may("system"), refetchInterval: focused ? 15_000 : false },
  );
  const system = node?.details?.system ?? null;
  const problem = node?.details?.problem ?? null;
  return (
    <Section>
      <Row
        title={name}
        subtitle={about.filter((part) => part !== null).join(" · ")}
        left={<StatusDot tone={node === null ? "ok" : TONES[node.status]} />}
        right={node === null ? undefined : <Muted>{t(`panel.servers.status.${node.status}`)}</Muted>}
        onPress={
          answers && may("systemHistory")
            ? () => router.push(routes.serverPage(server.id, "figures", node?.name))
            : undefined
        }
      />
      {answers && may("system") ? <ServerFigures metrics={metrics.data} /> : null}
      {node === null ? null : (
        <View style={{ paddingHorizontal: space.lg, paddingBottom: space.lg, gap: space.md }}>
          {node.status === "unreachable" || node.status === "blocked" ? (
            <Banner
              tone="bad"
              text={[
                problem === null ? null : t(`panel.servers.problem.${problem.code}`),
                node.lastSeenAt === null
                  ? t("panel.servers.never")
                  : t("panel.servers.away", { when: formatRelative(node.lastSeenAt, language) }),
              ]
                .filter((part) => part !== null)
                .join("\n")}
            />
          ) : null}
          <Muted>
            {[
              node.version === null ? null : t("panel.servers.version", { version: node.version }),
              system === null ? null : system.architecture,
              system?.cpus == null ? null : t("panel.servers.cores", { count: system.cpus }),
              system?.memoryBytes == null ? null : formatBytes(system.memoryBytes, language),
            ]
              .filter((part) => part !== null)
              .join(" · ")}
          </Muted>
          <VersionState node={node} />
          {(node.status === "unreachable" || node.status === "blocked") && may("reconnectNode") ? (
            <Reconnect node={node.name} />
          ) : null}
        </View>
      )}
    </Section>
  );
}

const versionText = (t: Translate, { state, version }: { state: string; version: string }): string =>
  state === "ahead"
    ? t("panel.servers.ahead")
    : t(`panel.servers.${state as "pending" | "running" | "failed"}`, { version });

/** A node of another version than its panel only starts, stops and deploys what it has. */
function VersionState({ node }: { node: ManagedNode }) {
  const { t } = useI18n();
  const may = useMay();
  const follow = useFollowAction();
  const update = useCall((api) => api.server.updateNode(node.name), {
    refresh: [["nodes"]],
    onDone: (entry) => follow(entry),
  });
  const state = node.details?.update ?? null;
  if (state === null) {
    return null;
  }
  const ask = async () => {
    const sure = await confirm(t, {
      title: t("panel.servers.updateTitle", { node: node.name }),
      body: t("panel.servers.updateBody"),
      action: t("panel.servers.update"),
    });
    if (sure) {
      update.mutate(undefined);
    }
  };
  return (
    <Banner tone={state.state === "failed" ? "bad" : "busy"} text={versionText(t, state)}>
      {state.state === "running" && state.actionId !== null ? (
        <Button
          label={t("move.notice.follow")}
          variant="secondary"
          compact
          onPress={() => follow({ id: state.actionId as string })}
        />
      ) : null}
      {(state.state === "failed" || state.state === "pending") &&
      node.status === "connected" &&
      may("updateNode") ? (
        <Button
          label={t("panel.servers.update")}
          variant="secondary"
          compact
          loading={update.isPending}
          onPress={() => {
            ask().catch(() => undefined);
          }}
        />
      ) : null}
    </Banner>
  );
}

function Reconnect({ node }: { node: string }) {
  const { t } = useI18n();
  const reconnect = useCall((api) => api.server.reconnectNode(node), {
    refresh: [["nodes"]],
    done: t("panel.servers.reconnecting", { node }),
  });
  return (
    <Button
      label={t("panel.servers.reconnect")}
      variant="secondary"
      compact
      loading={reconnect.isPending}
      onPress={() => reconnect.mutate(undefined)}
    />
  );
}
