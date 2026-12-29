import type { ServiceRef } from "@opsifier/client";
import {
  type BackupConfigEntry,
  type BackupKind,
  backupDatabaseName,
  backupSchedulePresets,
  type DatabaseBackupScope,
  DEFAULT_BACKUP_CRON,
  databaseBackupScopes,
  presetOfCron,
  type SaveBackupConfigRequest,
  saveBackupConfigRequest,
} from "@opsifier/contract";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { useCall, useServerQuery } from "../../state/use-server-query";
import { Button, Section } from "../../ui/components";
import { Chips } from "../../ui/kit/controls";
import { ChoiceRows, Folded, SwitchRow, TextField } from "../../ui/kit/fields";
import { QueryPart } from "../../ui/kit/QueryPart";
import { Sheet } from "../../ui/kit/sheet";
import { serviceKey } from "./keys";

const CUSTOM = "custom";
/** Every minute is there to try a plan out: from a phone, « Back up now » does it better. */
const TIMES = backupSchedulePresets.filter((preset) => preset.key !== "everyMinute");
const timeOf = (cron: string) => TIMES.find((time) => time.key === presetOfCron(cron))?.key ?? CUSTOM;

/** What is copied, when, to where, and how many copies stay. */
export function BackupPlanSheet({
  target,
  kind,
  plan,
  defaultDatabase,
  volumes,
  timeZone,
  onClose,
}: {
  target: ServiceRef;
  kind: BackupKind;
  /** Null to prepare a new one. */
  plan: BackupConfigEntry | null;
  defaultDatabase: string | null;
  volumes: readonly string[];
  timeZone: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [scope, setScope] = useState<DatabaseBackupScope>(
    plan === null || plan.scope === "volume" ? "database" : plan.scope,
  );
  const [name, setName] = useState(
    plan?.databaseName ?? plan?.volumeName ?? (kind === "database" ? defaultDatabase : volumes[0]) ?? "",
  );
  const [scheduled, setScheduled] = useState(plan === null || plan.enabled);
  const [cron, setCron] = useState(
    plan === null || plan.schedule === "" ? DEFAULT_BACKUP_CRON : plan.schedule,
  );
  const [ownTime, setOwnTime] = useState(timeOf(cron) === CUSTOM);
  const [place, setPlace] = useState<string | null>(plan?.storageProviderId ?? null);
  const [kept, setKept] = useState(plan?.retention == null ? "" : String(plan.retention));
  const [folder, setFolder] = useState(plan?.path ?? `${target.project}/${target.service}`);

  const databases = useServerQuery(
    serviceKey("backup-databases", target),
    (api) => api.pages.backupPlans.databases(target),
    { enabled: kind === "database" },
  );
  const destinations = useServerQuery(serviceKey("backup-destinations", target), (api) =>
    api.pages.backupPlans.destinations(target),
  );
  // A database can be named before its server says which it has: the list only spares the typing.
  const names = (databases.data?.databases ?? []).filter((one) => backupDatabaseName.safeParse(one).success);
  const options = destinations.data?.options ?? [];
  const chosen = options.find((option) => option.id === place) ?? (place === null ? options[0] : undefined);

  const common = {
    enabled: scheduled,
    schedule: cron,
    retention: kept === "" ? null : Number(kept),
    storageProviderId: chosen?.id ?? "",
    path: folder,
  };
  const checked = saveBackupConfigRequest.safeParse(
    kind === "volume"
      ? { kind, ...common, volumeName: name }
      : { kind, ...common, scope, ...(scope === "database" ? { databaseName: name } : {}) },
  );
  const wrong = (field: string) =>
    !checked.success && checked.error.issues.some((issue) => issue.path.includes(field));
  const save = useCall(
    (api, request: SaveBackupConfigRequest) =>
      plan === null
        ? api.pages.backupPlans.add(target, request)
        : api.pages.backupPlans.save(target, plan.id, request),
    { refresh: [serviceKey("backups", target)], done: t("work.backups.plan.saved"), onDone: onClose },
  );

  return (
    <Sheet
      title={t(plan === null ? "work.backups.plan.add" : "work.backups.plan.editTitle")}
      onClose={onClose}
      footer={
        <Button
          label={t("common.save")}
          loading={save.isPending}
          disabled={!checked.success}
          onPress={() => checked.success && save.mutate(checked.data)}
        />
      }
    >
      {kind === "volume" ? (
        <Section title={t("work.backups.plan.volume")}>
          <ChoiceRows
            options={volumes.map((volume) => ({ value: volume, label: volume }))}
            value={name}
            onChange={setName}
          />
        </Section>
      ) : (
        <>
          <Section title={t("work.backups.plan.what")}>
            <ChoiceRows
              options={databaseBackupScopes.map((one) => ({
                value: one,
                label: t(`work.backups.plan.scope.${one}`),
                detail: t(`work.backups.plan.scopeHint.${one}`),
              }))}
              value={scope}
              onChange={setScope}
            />
          </Section>
          {scope === "database" ? (
            <>
              <TextField
                label={t("work.backups.plan.database")}
                error={name !== "" && wrong("databaseName") ? t("work.backups.plan.databaseInvalid") : null}
                value={name}
                onChangeText={setName}
                mono
              />
              {names.length > 1 ? (
                <Chips
                  options={names.map((one) => ({ value: one, label: one }))}
                  value={name}
                  onChange={setName}
                />
              ) : null}
            </>
          ) : null}
        </>
      )}
      <Section>
        <SwitchRow
          title={t("work.backups.plan.scheduled")}
          subtitle={t("work.backups.plan.scheduledHint")}
          value={scheduled}
          onChange={setScheduled}
        />
      </Section>
      {scheduled ? (
        <>
          <Section
            title={t("work.backups.plan.when")}
            footer={t("work.backups.plan.zone", { zone: timeZone })}
          >
            <ChoiceRows
              options={[...TIMES.map((time) => time.key), CUSTOM].map((key) => ({
                value: key,
                label: t(`work.backups.plan.times.${key as "daily2"}`),
              }))}
              value={ownTime ? CUSTOM : timeOf(cron)}
              onChange={(key) => {
                setOwnTime(key === CUSTOM);
                setCron(TIMES.find((time) => time.key === key)?.cron ?? cron);
              }}
            />
          </Section>
          {ownTime ? (
            <TextField
              label={t("work.scripts.cron")}
              hint={t("work.scripts.cronHint")}
              error={wrong("schedule") ? t("work.scripts.cronInvalid") : null}
              value={cron}
              onChangeText={setCron}
              keyboardType="numbers-and-punctuation"
              mono
            />
          ) : null}
        </>
      ) : null}
      <Section
        title={t("work.backups.place")}
        footer={chosen?.offHost === false ? t("work.backups.plan.sameServer") : undefined}
      >
        <QueryPart query={destinations}>
          {() => (
            <ChoiceRows
              options={options.map((option) => ({ value: option.id, label: option.name }))}
              value={chosen?.id ?? ""}
              onChange={setPlace}
            />
          )}
        </QueryPart>
      </Section>
      {scheduled ? (
        <TextField
          label={t("work.backups.plan.keep")}
          hint={t("work.backups.plan.keepHint")}
          error={wrong("retention") ? t("work.backups.plan.keepInvalid") : null}
          value={kept}
          onChangeText={(text) => setKept(text.replace(/\D/g, ""))}
          placeholder={t("work.backups.plan.keepAll")}
          keyboardType="number-pad"
        />
      ) : null}
      <Folded title={t("work.backups.plan.more")}>
        <TextField
          label={t("work.backups.plan.folder")}
          hint={t("work.backups.plan.folderHint")}
          error={wrong("path") ? t("work.backups.plan.folderInvalid") : null}
          value={folder}
          onChangeText={setFolder}
          mono
        />
      </Folded>
    </Sheet>
  );
}
