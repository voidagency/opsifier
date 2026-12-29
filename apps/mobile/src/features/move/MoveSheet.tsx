import type { MoveBlocker, MoveWarning, ProjectMovePlan } from "@opsifier/contract";
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { actionTypeLabel } from "../../i18n/action-labels";
import { type Translate, useI18n } from "../../i18n/I18nProvider";
import { formatBytes } from "../../lib/format";
import { useCall, useFollowAction, useServerQuery } from "../../state/use-server-query";
import { Banner, Button, ErrorView, Loading, Muted, Row, Section } from "../../ui/components";
import { ChoiceRows, SwitchRow, TextField } from "../../ui/kit/fields";
import { Rows } from "../../ui/kit/Rows";
import { Sheet } from "../../ui/kit/sheet";
import { space } from "../../ui/theme";
import { useServers } from "../nodes/servers";

type NameOf = (node?: string | null) => string;

const SERVERS: ReadonlySet<string> = new Set(["from", "to", "server"]);

/**
 * Where a project goes, or one of its services, what that would do as both servers see it, then the name
 * to type. The plan is the panel's: the app only says it.
 */
export function MoveSheet({
  project,
  service = null,
  from,
  onClose,
}: {
  project: string;
  /** The one service that goes. Everything the project has there without it. */
  service?: string | null;
  /** The server it leaves, by the name of its node, or `main`. */
  from: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const follow = useFollowAction();
  const { servers, nameOf } = useServers();
  const others = servers.filter((server) => server.key !== from);
  const [picked, setPicked] = useState<string | null>(null);
  const [connected, setConnected] = useState(true);
  const [typed, setTyped] = useState("");
  const to = picked ?? others.find((server) => server.shut === null)?.key ?? null;
  const goes = service ?? project;
  const way = { from, to: to ?? "", ...(service === null ? {} : { service, privateNetwork: connected }) };
  const plan = useServerQuery(
    ["move", project, service, from, to, connected],
    (api) => api.movePlan(project, way),
    { enabled: to !== null, staleTime: 0 },
  );
  const move = useCall((api) => api.moveProject(project, { ...way, confirm: typed.trim() }), {
    refresh: [["projects"], ["project", project]],
    onDone: (entry) => {
      onClose();
      follow(entry);
    },
  });
  const ready = plan.data !== undefined && !plan.isError && !plan.isFetching;
  const blocked = (plan.data?.blockers.length ?? 0) > 0;
  const network = plan.data?.privateNetwork;

  return (
    <Sheet
      title={t("move.dialog.title", { project: goes })}
      onClose={onClose}
      footer={
        to === null ? undefined : (
          <Button
            label={blocked ? t("move.dialog.again") : t("move.dialog.submit", { to: nameOf(to) })}
            loading={move.isPending || (blocked && plan.isFetching)}
            disabled={!blocked && (!ready || typed.trim() !== goes)}
            onPress={() => {
              if (blocked) {
                plan.refetch().catch(() => undefined);
              } else {
                move.mutate(undefined);
              }
            }}
          />
        )
      }
    >
      <Muted>
        {service === null
          ? t("move.dialog.description", { from: nameOf(from) })
          : t("move.dialog.serviceDescription", { service, project, from: nameOf(from) })}
      </Muted>
      {to === null ? (
        <Banner tone="busy" text={t("move.dialog.nowhere")} />
      ) : (
        <>
          <Section title={t("move.dialog.to")} footer={t("move.dialog.toHint")}>
            <ChoiceRows
              options={others.map((server) => ({
                value: server.key,
                label: server.label,
                detail: server.shut === null ? (server.place ?? undefined) : t(`nodes.shut.${server.shut}`),
              }))}
              value={to}
              onChange={setPicked}
            />
          </Section>
          {plan.isError ? (
            <ErrorView error={plan.error} onRetry={() => plan.refetch()} />
          ) : plan.data === undefined ? (
            <View style={styles.reading}>
              <Loading />
              <Muted>{t("move.dialog.checking")}</Muted>
            </View>
          ) : (
            <>
              {service !== null && network?.enabled === false && (network.turnsOn || !connected) ? (
                <Section>
                  <SwitchRow
                    title={t("move.network.label", { project })}
                    subtitle={t(network.needed ? "move.network.needed" : "move.network.unseen")}
                    value={connected}
                    onChange={setConnected}
                  />
                </Section>
              ) : null}
              <Plan project={project} plan={plan.data} nameOf={nameOf} />
              {blocked ? null : (
                <TextField
                  label={t("common.typeName", { name: goes })}
                  value={typed}
                  onChangeText={setTyped}
                  placeholder={goes}
                />
              )}
            </>
          )}
        </>
      )}
    </Sheet>
  );
}

function Plan({ project, plan, nameOf }: { project: string; plan: ProjectMovePlan; nameOf: NameOf }) {
  const { t, language } = useI18n();
  const { service, services, restarts, privateNetwork, blockers, warnings, volumeBytes, freeBytes } = plan;
  const [from, to] = [nameOf(plan.from), nameOf(plan.to)];
  const bytes = (value: number) => formatBytes(value, language) ?? "–";
  const said = (kind: "blocker" | "warning", found: readonly (MoveBlocker | MoveWarning)[]) =>
    listed(
      found.map((one) => sentence(t, kind, one, nameOf, bytes, (type) => actionTypeLabel(type, language))),
    );
  const notes = [
    service === null ? t("move.plan.away", { to }) : t("move.plan.serviceAway", { service, to }),
    restarts.length === 0
      ? null
      : t("move.plan.restarts", {
          count: restarts.length,
          services: restarts
            .map((entry) => t("move.plan.restart", { service: entry.service, server: nameOf(entry.server) }))
            .join(", "),
        }),
    service !== null && (privateNetwork.enabled || privateNetwork.turnsOn)
      ? t("move.plan.sameAddress", { service, project })
      : null,
    t("move.plan.back", { from }),
    t("move.plan.kept", { from }),
  ].filter((note) => note !== null);
  return (
    <>
      <Section
        title={t("move.plan.services")}
        footer={
          volumeBytes === 0
            ? undefined
            : freeBytes === null
              ? t("move.plan.files", { size: bytes(volumeBytes) })
              : t("move.plan.room", { size: bytes(volumeBytes), free: bytes(freeBytes), to })
        }
      >
        <Rows items={services} keyOf={(one) => one.name}>
          {(one) => (
            <Row
              title={one.name}
              right={one.volumeBytes > 0 ? <Muted>{bytes(one.volumeBytes)}</Muted> : undefined}
            />
          )}
        </Rows>
      </Section>
      {blockers.length > 0 ? (
        <Section title={t("move.plan.blockers")}>
          <Banner tone="bad" text={said("blocker", blockers)} />
        </Section>
      ) : (
        <>
          {warnings.length === 0 ? null : (
            <Section title={t("move.plan.warnings")}>
              <Banner tone="busy" text={said("warning", warnings)} />
            </Section>
          )}
          <Muted>{listed(notes)}</Muted>
        </>
      )}
    </>
  );
}

const listed = (sentences: readonly string[]): string => {
  const once = [...new Set(sentences)];
  return once.length === 1 ? (once[0] as string) : once.map((one) => `• ${one}`).join("\n");
};

/**
 * A finding in the person's language. One this app doesn't know yet, or that lacks a detail its sentence
 * needs, is said in the panel's own words.
 */
function sentence(
  t: Translate,
  kind: "blocker" | "warning",
  { code, service, message, params }: MoveBlocker | MoveWarning,
  nameOf: NameOf,
  bytes: (value: number) => string,
  actionName: (type: string) => string,
): string {
  const named = Object.fromEntries(
    Object.entries(params).map(([key, value]) => [key, SERVERS.has(key) ? nameOf(value) : value]),
  );
  const key = `move.${kind}.${code === "apart" && params.milliseconds !== undefined ? "apartBy" : code}`;
  const text = (t as (key: string, vars: Record<string, string>) => string)(key, {
    ...named,
    service: service ?? "",
    ...(params.action === undefined ? {} : { action: actionName(params.action) }),
    ...(params.needed === undefined ? {} : { needed: bytes(Number(params.needed)) }),
    ...(params.free === undefined ? {} : { free: bytes(Number(params.free)) }),
  });
  return text === key || text.includes("{{") ? message : text;
}

const styles = StyleSheet.create({ reading: { gap: space.md, alignItems: "center" } });
