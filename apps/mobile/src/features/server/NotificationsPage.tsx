import {
  type NotificationChannel,
  type NotificationEvents,
  saveNotificationChannelRequest,
  testNotificationRequest,
} from "@opsifier/contract";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { formatRelative } from "../../lib/format";
import { useCall, useMay, useServerQuery } from "../../state/use-server-query";
import { Button, Muted, Row, Section, StatusDot } from "../../ui/components";
import { SwitchRow } from "../../ui/kit/fields";
import { QueryPart } from "../../ui/kit/QueryPart";
import { PulledScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { Sheet } from "../../ui/kit/sheet";
import { showToast } from "../../ui/kit/toast";

type PlainEvent = Exclude<keyof NotificationEvents, "diskUsage">;

/** In the order a person reads them: what is broken first, then what is only good to know. */
const EVENTS: readonly PlainEvent[] = [
  "serviceDown",
  "serverUnreachable",
  "certificateExpiring",
  "outsideSite",
  "backup",
  "scheduleMissed",
  "scriptFailed",
  "imageBuildFailed",
  "approvalAsked",
  "pipelineStopped",
  "deploy",
  "testsFailed",
  "vulnerabilityNew",
  "vulnerabilityFixed",
  "scanFailed",
  "depsCheckFailed",
  "projectExpiry",
  "updateAvailable",
  "dockerCleanup",
];

/** Where the panel's alerts go, which ones, and how the last ones went. */
export function NotificationsPage() {
  const { t, language } = useI18n();
  const may = useMay();
  const [open, setOpen] = useState<string | null>(null);
  const list = useServerQuery(["notifications"], (api) => api.server.notifications.list());
  const deliveries = useServerQuery(["deliveries"], (api) => api.server.notifications.deliveries(), {
    enabled: may("notificationDeliveries"),
  });
  const chosen = list.data?.channels.find(({ id }) => id === open);
  return (
    <PulledScreen queries={[list, deliveries]}>
      <Muted>{t("panel.notifications.lead")}</Muted>
      <QueryPart query={list}>
        {({ channels }) => (
          <Section footer={t("panel.notifications.addHint")}>
            <Rows items={channels} keyOf={({ id }) => id} empty={t("panel.notifications.none")}>
              {(channel) => (
                <Row
                  title={channel.name}
                  subtitle={[
                    [t(`panel.notifications.types.${channel.type}`), channel.target].join(" · "),
                    channel.lastDeliveryAt === null
                      ? t("panel.notifications.never")
                      : t(
                          channel.lastDeliveryOk === false
                            ? "panel.notifications.failed"
                            : "panel.notifications.ok",
                          {
                            when: formatRelative(channel.lastDeliveryAt, language),
                          },
                        ),
                  ].join("\n")}
                  left={
                    <StatusDot
                      tone={
                        channel.lastDeliveryAt === null
                          ? "off"
                          : channel.lastDeliveryOk === false
                            ? "bad"
                            : "ok"
                      }
                    />
                  }
                  onPress={() => setOpen(channel.id)}
                />
              )}
            </Rows>
          </Section>
        )}
      </QueryPart>
      {may("notificationDeliveries") ? (
        <Section title={t("panel.notifications.recent")}>
          <QueryPart query={deliveries}>
            {(data) => (
              <Rows
                items={data.deliveries.slice(0, 20)}
                keyOf={({ id }) => id}
                empty={t("panel.notifications.noRecent")}
              >
                {(delivery) => (
                  <Row
                    title={delivery.title}
                    subtitle={[
                      [
                        delivery.channelName,
                        formatRelative(delivery.createdAt, language),
                        delivery.status === "pending" ? t("panel.notifications.pending") : null,
                      ]
                        .filter((part) => part !== null)
                        .join(" · "),
                      delivery.status === "failed" ? delivery.lastError : null,
                    ]
                      .filter((part) => part !== null)
                      .join("\n")}
                    left={
                      <StatusDot
                        tone={
                          delivery.status === "sent" ? "ok" : delivery.status === "failed" ? "bad" : "busy"
                        }
                      />
                    }
                  />
                )}
              </Rows>
            )}
          </QueryPart>
        </Section>
      ) : null}
      {chosen === undefined ? null : <ChannelSheet channel={chosen} onClose={() => setOpen(null)} />}
    </PulledScreen>
  );
}

/** Which alerts one destination gets. Its address and its secrets stay as they are on the panel. */
function ChannelSheet({ channel, onClose }: { channel: NotificationChannel; onClose: () => void }) {
  const { t } = useI18n();
  const may = useMay();
  const [events, setEvents] = useState(channel.events);
  // What the panel keeps sealed is left out of what it says, and stays when it is left out of the answer.
  const saved = { type: channel.type, ...channel.config };
  const request = saveNotificationChannelRequest.safeParse({ name: channel.name, config: saved, events });
  const trial = testNotificationRequest.safeParse({ id: channel.id, config: saved });
  const save = useCall(
    (api, body: Parameters<typeof api.server.notifications.save>[1]) =>
      api.server.notifications.save(channel.id, body),
    { refresh: [["notifications"]], done: t("panel.notifications.saved"), onDone: onClose },
  );
  const test = useCall(
    (api, body: Parameters<typeof api.server.notifications.test>[0]) => api.server.notifications.test(body),
    {
      refresh: [["notifications"], ["deliveries"]],
      onDone: ({ ok, detail }) => showToast(ok ? t("panel.notifications.tested") : detail, ok ? "ok" : "bad"),
    },
  );
  const maySave = may("saveNotificationChannel") && request.success;
  const changed = JSON.stringify(events) !== JSON.stringify(channel.events);
  return (
    <Sheet
      title={channel.name}
      onClose={onClose}
      footer={
        maySave ? (
          <Button
            label={t("common.save")}
            disabled={!changed}
            loading={save.isPending}
            onPress={() => save.mutate(request.data)}
          />
        ) : undefined
      }
    >
      <Muted>{[t(`panel.notifications.types.${channel.type}`), channel.target].join(" · ")}</Muted>
      {may("testNotification") && trial.success ? (
        <Button
          label={t("panel.notifications.test")}
          variant="secondary"
          loading={test.isPending}
          onPress={() => test.mutate(trial.data)}
        />
      ) : null}
      <Section title={t("panel.notifications.events")}>
        <Rows items={EVENTS} keyOf={(event) => event}>
          {(event) => (
            <SwitchRow
              title={t(`panel.notifications.list.${event}`)}
              value={events[event]}
              disabled={!maySave}
              onChange={(value) => setEvents((before) => ({ ...before, [event]: value }))}
            />
          )}
        </Rows>
      </Section>
      <Section>
        <SwitchRow
          title={t("panel.notifications.list.diskUsage", { percent: events.diskUsage.minPercent })}
          value={events.diskUsage.enabled}
          disabled={!maySave}
          onChange={(enabled) =>
            setEvents((before) => ({ ...before, diskUsage: { ...before.diskUsage, enabled } }))
          }
        />
      </Section>
    </Sheet>
  );
}
