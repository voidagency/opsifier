import {
  archiveExtensions,
  isSupportedArchiveName,
  MAX_UPLOAD_BYTES,
  type ServiceSource,
  saveSourceRequest,
} from "@opsifier/contract";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatBytes } from "../../../../lib/format";
import { schemaErrors, useForm } from "../../../../lib/forms";
import { Button, Field, FileDrop, FileLine, FormBanner, Input, UploadProgress } from "../../../../ui";
import { sourceApi } from "./api";
import {
  EmbeddedBuild,
  type SourceSectionProps,
  useBuildDraft,
  useSaveSource,
  usesSharedSave,
} from "./SourceFormShared";

const ACCEPT = archiveExtensions.join(",");

function fileProblem(file: File, t: ReturnType<typeof useTranslation>["t"]): string | null {
  if (!isSupportedArchiveName(file.name)) {
    return t("errors.fileType");
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return t("errors.fileTooLarge", { limit: formatBytes(MAX_UPLOAD_BYTES) });
  }
  return null;
}

/** An archive of the code, unpacked again at every deploy. */
export function UploadSourceForm({
  project,
  service,
  source,
  build,
  onSaved,
  submitLabel,
}: SourceSectionProps) {
  const { t } = useTranslation(["service-source", "common"]);
  const saved = source?.type === "upload" ? source : null;
  const { save, finish } = useSaveSource({ project, service, onSaved });
  const shared = usesSharedSave(source, "upload");
  const draft = useBuildDraft(build);
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);

  const form = useForm({
    t,
    initialValues: { path: saved?.path ?? "/" },
    validate: (values) => {
      const problems = schemaErrors<"path">(
        saveSourceRequest,
        { type: "upload", ...values },
        { path: values.path.trim() === "" ? t("errors.pathRequired") : t("errors.pathInvalid") },
      );
      if (file === null && saved === null) {
        setFileError(t("errors.fileRequired"));
        return { ...problems, path: problems.path ?? " " };
      }
      return problems;
    },
    onSubmit: async (values) => {
      const buildConfig = shared ? draft.validate() : undefined;
      if (shared && buildConfig === undefined) {
        return;
      }
      if (file === null) {
        await save({ type: "upload", path: values.path });
        return;
      }
      setProgress(0);
      try {
        const uploaded: ServiceSource = await sourceApi.upload(
          project,
          service,
          file,
          values.path,
          setProgress,
        );
        if (shared && buildConfig !== undefined && buildConfig !== null) {
          await sourceApi.saveBuild(project, service, buildConfig);
        }
        setFile(null);
        await finish(uploaded);
      } finally {
        setProgress(null);
      }
    },
  });

  const choose = (candidate: File) => {
    const problem = fileProblem(candidate, t);
    setFileError(problem);
    setFile(problem === null ? candidate : null);
  };

  const percent = progress === null ? null : Math.round(progress * 100);

  return (
    <form onSubmit={form.handleSubmit} noValidate className="relative grid max-w-[650px] gap-4">
      {form.banner && <FormBanner>{form.banner}</FormBanner>}
      <FileDrop
        label={t("upload.choose")}
        prompt={t("upload.drop")}
        hint={t("upload.formats", { limit: formatBytes(MAX_UPLOAD_BYTES) })}
        accept={ACCEPT}
        disabled={form.pending}
        onChoose={choose}
      />
      {fileError !== null && <FormBanner>{fileError}</FormBanner>}
      {file !== null && <FileLine name={file.name} bytes={file.size} />}
      {file === null && saved !== null && (
        <FileLine label={t("upload.current")} name={saved.fileName} bytes={saved.sizeBytes} />
      )}
      {percent !== null && <UploadProgress percent={percent} label={t("upload.uploading", { percent })} />}
      <Field label={t("path")} hint={t("pathHint")} error={form.errors.path?.trim() || undefined}>
        <Input {...form.field("path")} mono placeholder="/" autoComplete="off" spellCheck={false} />
      </Field>
      {shared && <EmbeddedBuild draft={draft} />}
      <div>
        <Button type="submit" variant="primary" pending={form.pending}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
