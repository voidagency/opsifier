import type { ServiceRef } from "@opsifier/client";
import { type BackupConfigEntry, type BackupEntry, databaseEngines } from "@opsifier/contract";
import { useState } from "react";
import { type Translate, useI18n } from "../../i18n/I18nProvider";
import { formatBytes, formatMoment, formatRelative } from "../../lib/format";
import { useCall, useFollowAction, useMay, useServerQuery } from "../../state/use-server-query";
import { Banner, Button, Muted, Row, Section, Separator, StatusDot } from "../../ui/components";
import { CopyRow } from "../../ui/kit/controls";
import { confirm, showMenu } from "../../ui/kit/menu";
import { QueryScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { ConfirmByName, Sheet } from "../../ui/kit/sheet";
import type { Tone } from "../../ui/theme";
import { BackupPlanSheet } from "./BackupPlanSheet";
import { serviceKey } from "./keys";

const toneOf = (status: BackupEntry["status"]): Tone =>
  ({ running: "busy", succeeded: "ok", failed: "bad", cancelled: "off" })[status] as Tone;

const whatIs = (t: Translate, one: Pick<BackupEntry, "scope" | "databaseName" | "volumeName">): string =>
  t(`work.backups.scopes.${one.scope}`, { name: one.databaseName ?? one.volumeName ?? "" }).trim();

/** What is copied elsewhere, the copies there are, and putting one back. */
export function BackupsPage({ target }: { target: ServiceRef }) {
  const { t, language } = useI18n();
  const may = useMay();
  const follow = useFollowAction();
  const [chosen, setChosen] = useState<BackupEntry | null>(null);
  const [restoring, setRestoring] = useState<BackupEntry | null>(null);
  const [planning, setPlanning] = useState<BackupConfigEntry | "new" | null>(null);
  const detail = useServerQuery(serviceKey("service", target), (api) => api.service(target));
  const backups = useServerQuery(serviceKey("backups", target), (api) => api.backups(target), {
    refetchInterval: (data) =>
      data !== undefined && [...data.backups, ...data.restores].some((one) => one.status === "running")
        ? 4_000
        : false,
  });
  const run = useCall((api, config: string) => api.runBackup(target, config), {
    refresh: [serviceKey("backups", target)],
    done: t("work.backups.started"),
    onDone: follow,
  });
  const type = detail.data?.type;
  const kind =
    type === undefined
      ? null
      : (databaseEngines as readonly string[]).includes(type)
        ? ("database" as const)
        : ("volume" as const);
  const refresh = [serviceKey("backups", target)];
  const drop = useCall((api, config: string) => api.pages.backupPlans.remove(target, config), {
    refresh,
    done: t("work.backups.plan.removed"),
  });
  const remove = useCall((api, copy: string) => api.pages.removeBackup(target, copy), {
    refresh,
    done: t("work.backups.removing"),
    onDone: () => setChosen(null),
  });
  const askDrop = async (plan: BackupConfigEntry) => {
    const sure = await confirm(t, {
      title: t("work.backups.plan.removeTitle"),
      body: t("work.backups.plan.removeText"),
      action: t("work.backups.plan.remove"),
      destructive: true,
    });
    if (sure) {
      drop.mutate(plan.id);
    }
  };
  const askRemove = async (copy: BackupEntry) => {
    const sure = await confirm(t, {
      title: t("work.backups.removeCopyTitle"),
      body: t("work.backups.removeCopyText"),
      action: t("common.delete"),
      destructive: true,
    });
    if (sure) {
      remove.mutate(copy.id);
    }
  };
  const mayRun = may("runBackup", target.project);
  const mayPlan = may("saveBackupPlan", target.project);
  const mayDrop = may("removeBackupPlan", target.project);
  const aboutPlan = (plan: BackupConfigEntry) =>
    [
      plan.storageProviderName,
      !plan.enabled
        ? t(plan.schedule === "" ? "work.backups.manual" : "work.backups.paused")
        : plan.nextRunAt === null
          ? null
          : t("work.backups.next", { when: formatMoment(plan.nextRunAt, language) }),
      plan.lastRun === null || plan.lastRun.finishedAt === null
        ? null
        : t("work.backups.lastRun", { when: formatRelative(plan.lastRun.finishedAt, language) }),
      plan.destinationReady ? null : t("work.backups.noPlace"),
    ]
      .filter((part) => part !== null)
      .join(" · ");
  const aboutCopy = (copy: BackupEntry) =>
    [
      t(`work.backups.status.${copy.status}`),
      formatMoment(copy.createdAt, language),
      formatBytes(copy.sizeBytes, language),
      t(`work.backups.origin.${copy.origin}`),
      copy.deletedAt === null ? null : t("work.backups.gone"),
    ]
      .filter((part) => part !== null)
      .join(" · ");
  const openPlan = (plan: BackupConfigEntry) =>
    showMenu(
      t,
      [
        mayRun && plan.destinationReady
          ? { label: t("work.backups.now"), icon: "cloud-upload-outline", onPress: () => run.mutate(plan.id) }
          : null,
        mayPlan
          ? {
              label: t("work.backups.plan.edit"),
              icon: "create-outline",
              onPress: () => setPlanning(plan),
            }
          : null,
        mayDrop
          ? {
              label: t("work.backups.plan.remove"),
              icon: "trash-outline",
              destructive: true,
              onPress: () => askDrop(plan),
            }
          : null,
      ],
      whatIs(t, plan),
    );
  return (
    <QueryScreen query={backups}>
      {(data) => (
        <>
          {data.restores.some((restore) => restore.unresolved) ? (
            <Banner tone="bad" text={t("work.backups.unresolved")} />
          ) : null}
          <Section title={t("work.backups.plans")}>
            <Rows items={data.configs} keyOf={(plan) => plan.id} empty={t("work.backups.plansEmpty")}>
              {(plan) => (
                <Row
                  title={whatIs(t, plan)}
                  subtitle={aboutPlan(plan)}
                  left={
                    <StatusDot
                      tone={
                        !plan.destinationReady
                          ? "bad"
                          : plan.lastRun === null
                            ? "off"
                            : toneOf(plan.lastRun.status)
                      }
                    />
                  }
                  onPress={mayRun || mayPlan || mayDrop ? () => openPlan(plan) : undefined}
                  chevron={false}
                />
              )}
            </Rows>
          </Section>
          {kind === null || !may("addBackupPlan", target.project) ? null : kind === "volume" &&
            data.volumes.length === 0 ? (
            <Muted>{t("work.backups.plan.noVolume")}</Muted>
          ) : (
            <Button label={t("work.backups.plan.add")} onPress={() => setPlanning("new")} />
          )}
          <Section title={t("work.backups.copies")}>
            <Rows items={data.backups} keyOf={(copy) => copy.id} empty={t("work.backups.copiesEmpty")}>
              {(copy) => (
                <Row
                  title={copy.name ?? whatIs(t, copy)}
                  subtitle={aboutCopy(copy)}
                  left={<StatusDot tone={toneOf(copy.status)} />}
                  onPress={() => setChosen(copy)}
                />
              )}
            </Rows>
          </Section>
          {data.restores.length === 0 ? null : (
            <Section title={t("work.backups.restoring")}>
              <Rows items={data.restores.slice(0, 10)} keyOf={(restore) => restore.id}>
                {(restore) => (
                  <Row
                    title={whatIs(t, restore)}
                    subtitle={[
                      t(`work.backups.status.${restore.status}`),
                      formatMoment(restore.createdAt, language),
                      restore.actorEmail,
                    ]
                      .filter((part) => part !== null)
                      .join(" · ")}
                    left={<StatusDot tone={toneOf(restore.status)} />}
                    onPress={
                      restore.actionId === null ? undefined : () => follow({ id: restore.actionId as string })
                    }
                  />
                )}
              </Rows>
            </Section>
          )}
          {chosen === null ? null : (
            <Copy
              copy={chosen}
              mayRestore={chosen.restorable && may("restoreBackup", target.project)}
              onRemove={
                chosen.status !== "running" &&
                chosen.deletedAt === null &&
                may("removeBackup", target.project)
                  ? () => askRemove(chosen)
                  : null
              }
              removing={remove.isPending}
              onRestore={() => {
                setChosen(null);
                setRestoring(chosen);
              }}
              onClose={() => setChosen(null)}
            />
          )}
          {restoring === null ? null : (
            <Restore target={target} copy={restoring} onClose={() => setRestoring(null)} />
          )}
          {planning === null || kind === null ? null : (
            <BackupPlanSheet
              target={target}
              kind={kind}
              plan={planning === "new" ? null : planning}
              defaultDatabase={data.defaultDatabase}
              volumes={data.volumes}
              timeZone={data.timezone}
              onClose={() => setPlanning(null)}
            />
          )}
        </>
      )}
    </QueryScreen>
  );
}

function Copy({
  copy,
  mayRestore,
  onRemove,
  removing,
  onRestore,
  onClose,
}: {
  copy: BackupEntry;
  mayRestore: boolean;
  /** Null when this account can't, or when there is nothing left to delete. */
  onRemove: (() => void) | null;
  removing: boolean;
  onRestore: () => void;
  onClose: () => void;
}) {
  const { t, language } = useI18n();
  const size = formatBytes(copy.sizeBytes, language);
  return (
    <Sheet
      title={copy.name ?? whatIs(t, copy)}
      onClose={onClose}
      footer={
        mayRestore ? (
          <Button label={t("work.backups.restore")} variant="danger" onPress={onRestore} />
        ) : undefined
      }
    >
      {copy.error === null ? null : <Banner tone="bad" text={copy.error} />}
      <Section>
        <Row title={t("work.backups.made")} subtitle={formatMoment(copy.createdAt, language)} />
        <Separator />
        <Row title={t("work.backups.place")} subtitle={copy.storageProviderName} />
        <Separator />
        <CopyRow title={t("work.backups.file")} value={copy.path} mono />
        {size === null ? null : (
          <>
            <Separator />
            <Row title={t("work.backups.size")} subtitle={size} />
          </>
        )}
        {copy.engine === null ? null : (
          <>
            <Separator />
            <Row
              title={t("work.backups.engine")}
              subtitle={[copy.engine, copy.engineVersion].filter(Boolean).join(" ")}
            />
          </>
        )}
      </Section>
      {onRemove === null ? null : (
        <Button
          label={t("work.backups.removeCopy")}
          variant="secondary"
          loading={removing}
          onPress={onRemove}
        />
      )}
    </Sheet>
  );
}

/** Puts a copy over what is there: the panel wants the name of what it replaces, typed. */
function Restore({ target, copy, onClose }: { target: ServiceRef; copy: BackupEntry; onClose: () => void }) {
  const { t, language } = useI18n();
  const follow = useFollowAction();
  const name = copy.databaseName ?? copy.volumeName ?? target.service;
  const restore = useCall((api) => api.pages.restoreBackup(target, copy.id, { confirm: name }), {
    refresh: [serviceKey("backups", target)],
    onDone: (entry) => {
      onClose();
      follow(entry);
    },
  });
  return (
    <ConfirmByName
      title={t("work.backups.restoreTitle")}
      text={t(`work.backups.restoreText.${copy.scope}`, { target: name })}
      name={name}
      action={t("work.backups.restoreAction")}
      busy={restore.isPending}
      onConfirm={() => restore.mutate(undefined)}
      onClose={onClose}
    >
      <Muted>{[whatIs(t, copy), formatMoment(copy.createdAt, language)].join(" · ")}</Muted>
    </ConfirmByName>
  );
}
