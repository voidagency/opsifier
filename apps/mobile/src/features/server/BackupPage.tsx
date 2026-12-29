import type { ServerBackupState } from "@opsifier/contract";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { formatBytes, formatMoment, formatRelative } from "../../lib/format";
import { useCall, useFollowAction, useMay, useServerQuery } from "../../state/use-server-query";
import { Banner, Button, Muted, Row, Section, Separator, StatusDot } from "../../ui/components";
import { QueryPart } from "../../ui/kit/QueryPart";
import { PulledScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import type { Tone } from "../../ui/theme";
import { useOneServer } from "./one-server";

const TONES: Record<NonNullable<ServerBackupState["lastRun"]>["status"], Tone> = {
  running: "busy",
  succeeded: "ok",
  failed: "bad",
};

/** The backup of a whole server: how the last one went, where it goes, and one more when asked. */
export function BackupPage() {
  const { t, language } = useI18n();
  const may = useMay();
  const follow = useFollowAction();
  const { key, on, choice } = useOneServer();
  const [listed, setListed] = useState(false);
  const state = useServerQuery([...key, "backup"], (api) => on(api).backup.state(), {
    refetchInterval: (data) => (data?.lastRun?.status === "running" ? 5_000 : false),
  });
  const copies = useServerQuery([...key, "backup-copies"], (api) => on(api).backup.copies(), {
    enabled: listed,
  });
  const run = useCall((api) => on(api).backup.run(), {
    refresh: [[...key, "backup"]],
    done: t("panel.backup.started"),
    onDone: (entry) => follow(entry),
  });
  const size = (bytes: number | null) => formatBytes(bytes, language) ?? "–";
  return (
    <PulledScreen queries={[state]}>
      {choice}
      <Muted>{t("panel.backup.lead")}</Muted>
      <QueryPart query={state}>
        {(data) => {
          const last = data.lastRun;
          const destination = data.destinations.find(({ id }) => id === data.providerId);
          return (
            <>
              {data.enabled ? null : (
                <Banner tone="busy" text={`${t("panel.backup.off")} ${t("panel.backup.offHint")}`} />
              )}
              <Section>
                <Row
                  title={t("panel.backup.last")}
                  subtitle={
                    last === null
                      ? t("panel.backup.never")
                      : [
                          t(`panel.backup.${last.status}`, {
                            when: formatRelative(last.finishedAt ?? last.startedAt, language),
                          }),
                          last.status === "succeeded"
                            ? t("panel.backup.sizes", {
                                read: size(last.processedBytes),
                                added: size(last.addedBytes),
                              })
                            : null,
                          last.error,
                        ]
                          .filter((part) => part !== null)
                          .join("\n")
                  }
                  left={<StatusDot tone={last === null ? "off" : TONES[last.status]} />}
                  onPress={last === null ? undefined : () => follow({ id: last.actionId })}
                />
                {data.nextRunAt === null ? null : (
                  <>
                    <Separator />
                    <Row title={t("panel.backup.next")} subtitle={formatMoment(data.nextRunAt, language)} />
                  </>
                )}
                {destination === undefined ? null : (
                  <>
                    <Separator />
                    <Row
                      title={t("panel.backup.destination")}
                      subtitle={
                        destination.kind === "local"
                          ? `${destination.name}\n${t("panel.backup.sameDisk")}`
                          : destination.name
                      }
                    />
                    <Separator />
                    <Row
                      title={t("panel.backup.kept")}
                      subtitle={t("panel.backup.keptValue", {
                        daily: data.keepDaily,
                        weekly: data.keepWeekly,
                        monthly: data.keepMonthly,
                      })}
                    />
                  </>
                )}
              </Section>
              {data.enabled && may("runServerBackup") ? (
                <Button
                  label={t("panel.backup.run")}
                  loading={run.isPending}
                  disabled={last?.status === "running"}
                  onPress={() => run.mutate(undefined)}
                />
              ) : null}
              {destination === undefined || !may("serverBackupCopies") ? null : listed ? (
                <Section title={t("panel.backup.copies")}>
                  <QueryPart query={copies}>
                    {({ snapshots }) => (
                      <Rows items={snapshots} keyOf={(one) => one.id} empty={t("panel.backup.noCopies")}>
                        {(one) => (
                          <Row
                            title={formatMoment(one.time, language)}
                            subtitle={t("panel.backup.copyOf", {
                              host: one.hostname,
                              added: size(one.addedBytes),
                            })}
                          />
                        )}
                      </Rows>
                    )}
                  </QueryPart>
                </Section>
              ) : (
                <Button
                  label={t("panel.backup.showCopies")}
                  variant="secondary"
                  onPress={() => setListed(true)}
                />
              )}
            </>
          );
        }}
      </QueryPart>
    </PulledScreen>
  );
}
