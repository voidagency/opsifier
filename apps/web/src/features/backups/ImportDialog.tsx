import {
  type ActionEntry,
  archiveExtensions,
  type ImportOptions,
  importFilesRequest,
  importSqlRequest,
  isSupportedArchiveName,
} from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatBytes } from "../../lib/format";
import { schemaErrors, useForm } from "../../lib/forms";
import {
  Button,
  Checkbox,
  Dialog,
  Field,
  FileDrop,
  FileLine,
  FormBanner,
  Input,
  MonoValue,
  Segmented,
  Select,
  UploadProgress,
} from "../../ui";
import { databasesQuery, destinationsQuery, type ImportSource, importApi, type SendingOptions } from "./api";
import { MissingHere } from "./MissingHere";

export interface ImportDialogProps {
  project: string;
  service: string;
  scope: "database" | "volume";
  options: ImportOptions;
  defaultDatabase: string | null;
  onClose: () => void;
  onStarted: (action: ActionEntry) => Promise<unknown>;
}

interface ImportValues extends Record<string, unknown> {
  origin: "device" | "storage";
  file: File | null;
  storageProviderId: string;
  path: string;
  databaseName: string;
  emptyFirst: boolean;
  volumeName: string;
  folder: string;
  stripTopFolder: boolean;
  safetyBackup: boolean;
  confirm: string;
}

/** One file on its way: how much has left, and a way to stop it. Leaving the page stops it too. */
function useUpload() {
  const [percent, setPercent] = useState<number | null>(null);
  const controller = useRef<AbortController | null>(null);
  const stop = () => controller.current?.abort();
  useEffect(() => () => controller.current?.abort(), []);

  /** Null when it was stopped. */
  const run = async <T,>(send: (options: SendingOptions) => Promise<T>): Promise<T | null> => {
    const started = new AbortController();
    const { signal } = started;
    controller.current = started;
    setPercent(0);
    try {
      return await send({ signal, onProgress: (fraction) => setPercent(Math.round(fraction * 100)) });
    } catch (error) {
      if (signal.aborted) {
        return null;
      }
      throw error;
    } finally {
      setPercent(null);
    }
  };
  return { percent, stop, run };
}

/** Where a folder of a volume is in the container. */
const pathInContainer = (mountPath: string, folder: string): string =>
  [mountPath.replace(/\/+$/, ""), folder.trim().replace(/^\/+|\/+$/g, "")]
    .filter((part) => part !== "")
    .join("/");

/** Bringing in a file made elsewhere: SQL for a database, an archive for a volume. */
export function ImportDialog({
  project,
  service,
  scope,
  options,
  defaultDatabase,
  onClose,
  onStarted,
}: ImportDialogProps) {
  const { t } = useTranslation(["backups", "common"]);
  const databasesId = useId();
  const upload = useUpload();
  const { data: databases } = useQuery({
    ...databasesQuery(project, service),
    enabled: scope === "database",
  });
  const { data: destinations } = useQuery({
    ...destinationsQuery(project, service),
    enabled: options.fromStorage,
  });

  const limit = formatBytes(options.maxUploadBytes);
  const fileProblem = (file: File): string | undefined => {
    if (scope === "volume" && !isSupportedArchiveName(file.name)) {
      return t("errors.fileType");
    }
    return file.size > options.maxUploadBytes ? t("errors.fileTooLarge", { limit }) : undefined;
  };
  const targetOf = (values: ImportValues) => (scope === "database" ? values.databaseName : values.volumeName);

  const start = (values: ImportValues, source: ImportSource): Promise<ActionEntry> => {
    const { databaseName, emptyFirst, volumeName, folder, stripTopFolder, safetyBackup, confirm } = values;
    return scope === "database"
      ? importApi.sql(project, service, source, { databaseName, emptyFirst, confirm })
      : importApi.files(project, service, source, {
          volumeName,
          folder,
          stripTopFolder,
          safetyBackup,
          confirm,
        });
  };

  const form = useForm<ImportValues>({
    t,
    initialValues: {
      origin: "device",
      file: null,
      storageProviderId: "",
      path: "",
      databaseName: defaultDatabase ?? "",
      emptyFirst: false,
      volumeName: options.volumes[0]?.name ?? "",
      folder: "",
      stripTopFolder: false,
      safetyBackup: true,
      confirm: "",
    },
    validate: (values) => {
      const path = values.path.trim();
      const {
        storageProviderId,
        path: pathProblem,
        ...errors
      } = schemaErrors<keyof ImportValues & string>(
        scope === "database" ? importSqlRequest : importFilesRequest,
        values,
        {
          storageProviderId: t("errors.provider"),
          path:
            scope === "volume" && path !== "" && !isSupportedArchiveName(path)
              ? t("errors.fileType")
              : t("errors.restorePath"),
          databaseName: t("errors.databaseName"),
          volumeName: t("errors.volumeName"),
          folder: t("errors.folder"),
          confirm: t("restore.confirmRequired"),
        },
      );
      if (values.confirm !== targetOf(values)) {
        errors.confirm = t("restore.confirmRequired");
      }
      // Of the two places a file can be in, only the one that was picked can be wrong.
      return values.origin === "storage"
        ? { ...errors, storageProviderId, path: pathProblem }
        : { ...errors, file: values.file === null ? t("errors.file") : fileProblem(values.file) };
    },
    onSubmit: async (values) => {
      const { origin, file, storageProviderId, path } = values;
      const action =
        origin === "device" && file !== null
          ? await upload.run((sending) => start(values, { file, ...sending }))
          : await start(values, { storageProviderId, path });
      if (action !== null) {
        await onStarted(action);
        onClose();
      }
    },
  });

  const { values, errors, pending } = form;
  const { file } = values;
  const target = targetOf(values);
  const volume = options.volumes.find(({ name }) => name === values.volumeName);

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !pending && onClose()}
      title={t(`import.title.${scope}`)}
      description={t(`import.description.${scope}`)}
      onSubmit={form.handleSubmit}
      footer={
        <>
          {upload.percent === null ? (
            <Button variant="ghost" onClick={onClose} disabled={pending}>
              {t("common:actions.cancel")}
            </Button>
          ) : (
            <Button variant="ghost" onClick={upload.stop}>
              {t("import.stopUpload")}
            </Button>
          )}
          <Button type="submit" variant="danger" pending={pending}>
            {t("import.confirm")}
          </Button>
        </>
      }
    >
      <fieldset disabled={pending} className="m-0 grid min-w-0 gap-4 border-0 p-0">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        {options.fromStorage && (
          <div className="grid gap-1.5">
            <span className="text-sm font-medium">{t("import.origin")}</span>
            <Segmented
              label={t("import.origin")}
              value={values.origin}
              onChange={(origin) => form.set("origin", origin)}
              options={[
                { value: "device", label: t("import.origins.device") },
                { value: "storage", label: t("import.origins.storage") },
              ]}
            />
          </div>
        )}
        {values.origin === "device" ? (
          <Field
            label={t("import.file")}
            hint={t(`import.formats.${scope}`, { limit })}
            error={errors.file ?? (file === null ? undefined : fileProblem(file))}
          >
            <FileDrop
              prompt={t(`import.drop.${scope}`)}
              accept={scope === "volume" ? archiveExtensions.join(",") : undefined}
              disabled={pending}
              onChoose={(chosen) => form.set("file", chosen)}
            />
            {file !== null && <FileLine name={file.name} bytes={file.size} />}
            {upload.percent !== null && (
              <UploadProgress
                percent={upload.percent}
                label={t("import.uploading", { percent: upload.percent })}
              />
            )}
          </Field>
        ) : (
          <>
            <div className="grid gap-1.5">
              <Field
                label={t("import.provider")}
                hint={t("import.providerHint")}
                error={errors.storageProviderId}
              >
                <Select
                  value={values.storageProviderId}
                  onValueChange={(value) => form.set("storageProviderId", value)}
                  options={(destinations?.options ?? []).map(({ id, name }) => ({ value: id, label: name }))}
                  placeholder={t("import.providerPlaceholder")}
                />
              </Field>
              <MissingHere project={project} service={service} />
            </div>
            <Field label={t("import.file")} hint={t("restore.fromPath.pathHint")} error={errors.path}>
              <Input
                {...form.field("path")}
                mono
                autoComplete="off"
                spellCheck={false}
                placeholder={scope === "database" ? "exports/app.sql.gz" : "exports/files.tar.gz"}
              />
            </Field>
          </>
        )}
        {scope === "database" ? (
          <>
            <Field
              label={t("config.databaseName")}
              hint={t("import.databaseHint")}
              error={errors.databaseName}
            >
              <Input
                {...form.field("databaseName")}
                mono
                autoComplete="off"
                spellCheck={false}
                list={databasesId}
                placeholder={t("config.databasePlaceholder")}
              />
              <datalist id={databasesId}>
                {databases?.databases.map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
            </Field>
            <Checkbox
              label={t("import.emptyFirst")}
              hint={t("import.emptyFirstHint")}
              checked={values.emptyFirst}
              onChange={(event) => form.set("emptyFirst", event.currentTarget.checked)}
            />
          </>
        ) : (
          <>
            <Field label={t("config.volume")} hint={t("import.volumeHint")} error={errors.volumeName}>
              <Select
                value={values.volumeName}
                onValueChange={(value) => form.set("volumeName", value)}
                options={options.volumes.map(({ name }) => ({ value: name, label: name }))}
              />
            </Field>
            <Field
              label={t("import.folder")}
              hint={t("import.folderHint", { path: pathInContainer(volume?.path ?? "", values.folder) })}
              error={errors.folder}
              optional
            >
              <Input {...form.field("folder")} mono autoComplete="off" spellCheck={false} />
            </Field>
            <Checkbox
              label={t("import.stripTopFolder")}
              hint={t("import.stripTopFolderHint")}
              checked={values.stripTopFolder}
              onChange={(event) => form.set("stripTopFolder", event.currentTarget.checked)}
            />
            <Checkbox
              label={t("import.safetyBackup")}
              hint={t("import.safetyBackupHint")}
              checked={values.safetyBackup}
              onChange={(event) => form.set("safetyBackup", event.currentTarget.checked)}
            />
          </>
        )}
        <Field
          label={
            <>
              {t("common:confirm.typeToConfirm")} <MonoValue value={target} className="font-medium" />
            </>
          }
          hint={t("restore.confirmHint")}
          error={errors.confirm}
        >
          <Input
            {...form.field("confirm")}
            mono
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        </Field>
      </fieldset>
    </Dialog>
  );
}
