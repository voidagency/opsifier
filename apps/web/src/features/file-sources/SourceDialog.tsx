import {
  type FileSource,
  type FileSourceList,
  type SaveFileSourceRequest,
  saveFileSourceRequest,
  suggestedExclusions,
} from "@opsifier/contract";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { schemaErrors, useForm } from "../../lib/forms";
import { Button, Dialog, Field, FormBanner, Input, Select, Textarea, toast } from "../../ui";
import { fileSourcesApi } from "./api";

interface SourceValues extends Record<string, unknown> {
  host: string;
  port: string;
  user: string;
  sourceFolder: string;
  volumeName: string;
  folder: string;
  /** One folder a line. */
  exclude: string;
}

const linesOf = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

const requestOf = ({ port, exclude, ...values }: SourceValues): SaveFileSourceRequest => ({
  ...values,
  port: Number(port),
  exclude: linesOf(exclude),
});

/** Where the files are, on a server the panel does not manage, and where they go. */
export function SourceDialog({
  project,
  service,
  volumes,
  editing,
  onClose,
  onSaved,
}: {
  project: string;
  service: string;
  volumes: FileSourceList["volumes"];
  /** The one to change. A new one without it. */
  editing?: FileSource;
  onClose: () => void;
  onSaved: () => unknown;
}) {
  const { t } = useTranslation(["file-sources", "common"]);
  // Proposed as long as nobody has written there.
  const [proposing, setProposing] = useState(editing === undefined);

  const form = useForm<SourceValues>({
    t,
    initialValues: {
      host: editing?.host ?? "",
      port: String(editing?.port ?? 22),
      user: editing?.user ?? "",
      sourceFolder: editing?.sourceFolder ?? "",
      volumeName: editing?.volumeName ?? volumes[0]?.name ?? "",
      folder: editing?.folder ?? "",
      exclude: editing?.exclude.join("\n") ?? "",
    },
    validate: (values) =>
      schemaErrors<keyof SourceValues & string>(saveFileSourceRequest, requestOf(values), {
        host: t("errors.host"),
        port: t("errors.port"),
        user: t("errors.user"),
        sourceFolder: t("errors.sourceFolder"),
        volumeName: t("errors.volumeName"),
        folder: t("errors.folder"),
        exclude: t("errors.exclude"),
      }),
    onSubmit: async (values) => {
      const request = requestOf(values);
      await (editing === undefined
        ? fileSourcesApi.create(project, service, request)
        : fileSourcesApi.update(project, service, editing.id, request));
      await onSaved();
      toast.success(t(editing === undefined ? "added" : "changed"));
      onClose();
    },
  });

  const { values, errors, pending } = form;
  const volume = volumes.find(({ name }) => name === values.volumeName);
  // A volume the service no longer has stays named, so that it can be seen before it is changed.
  const names = [...new Set([...volumes.map(({ name }) => name), values.volumeName])].filter(
    (name) => name !== "",
  );

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !pending && onClose()}
      title={t(editing === undefined ? "dialog.addTitle" : "dialog.editTitle")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={pending}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={pending}>
            {t(editing === undefined ? "dialog.add" : "dialog.save")}
          </Button>
        </>
      }
    >
      <fieldset disabled={pending} className="m-0 grid min-w-0 gap-4 border-0 p-0">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <div className="grid grid-cols-[minmax(0,1fr)_6rem] items-start gap-3">
          <Field label={t("dialog.host")} hint={t("dialog.hostHint")} error={errors.host}>
            <Input {...form.field("host")} mono autoFocus autoComplete="off" spellCheck={false} />
          </Field>
          <Field label={t("dialog.port")} hint={t("dialog.portHint")} error={errors.port}>
            <Input {...form.field("port")} mono inputMode="numeric" />
          </Field>
        </div>
        <Field label={t("dialog.user")} hint={t("dialog.userHint")} error={errors.user}>
          <Input {...form.field("user")} mono autoComplete="off" spellCheck={false} placeholder="deploy" />
        </Field>
        <Field
          label={t("dialog.sourceFolder")}
          hint={t(editing === undefined ? "dialog.sourceFolderHint" : "dialog.sourceFolderChange")}
          error={errors.sourceFolder}
        >
          <Input
            {...form.field("sourceFolder")}
            mono
            autoComplete="off"
            spellCheck={false}
            placeholder="/var/www/site/files"
            onChange={(event) => {
              const folder = event.currentTarget.value;
              form.set("sourceFolder", folder);
              if (proposing) {
                form.set("exclude", suggestedExclusions(folder).join("\n"));
              }
            }}
          />
        </Field>
        <Field label={t("dialog.volume")} hint={t("dialog.volumeHint")} error={errors.volumeName}>
          <Select
            value={values.volumeName}
            onValueChange={(name) => form.set("volumeName", name)}
            options={names.map((name) => ({ value: name, label: name }))}
          />
        </Field>
        <Field
          label={t("dialog.folder")}
          hint={t("dialog.folderHint", {
            path: [volume?.path ?? "", values.folder.trim().replace(/^\/+|\/+$/g, "")]
              .filter((part) => part !== "")
              .join("/"),
          })}
          error={errors.folder}
          optional
        >
          <Input {...form.field("folder")} mono autoComplete="off" spellCheck={false} />
        </Field>
        <Field label={t("dialog.exclude")} hint={t("dialog.excludeHint")} error={errors.exclude} optional>
          <Textarea
            {...form.field("exclude")}
            mono
            rows={5}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setProposing(false);
              form.set("exclude", event.currentTarget.value);
            }}
          />
        </Field>
      </fieldset>
    </Dialog>
  );
}
