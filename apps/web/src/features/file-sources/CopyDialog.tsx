import {
  type ActionEntry,
  copyFilesRequest,
  DEFAULT_DELETE_LIMIT_PERCENT,
  type FileSource,
  isComparisonCurrent,
} from "@opsifier/contract";
import { useTranslation } from "react-i18next";
import { formatBytes } from "../../lib/format";
import { schemaErrors, useForm } from "../../lib/forms";
import { Button, Checkbox, Dialog, Field, FormBanner, Input, MonoValue } from "../../ui";
import { fileSourcesApi } from "./api";

interface CopyValues extends Record<string, unknown> {
  safetyBackup: boolean;
  deleteExtra: boolean;
  deleteLimitPercent: string;
  confirm: string;
}

/** What a copy may do, decided before it starts. Left as it opens, it takes nothing away. */
export function CopyDialog({
  project,
  service,
  source,
  onClose,
  onStarted,
}: {
  project: string;
  service: string;
  source: FileSource;
  onClose: () => void;
  onStarted: (action: ActionEntry) => void;
}) {
  const { t, i18n } = useTranslation(["file-sources", "common"]);
  const { volumeName, lastComparison } = source;
  const found = isComparisonCurrent(source) ? lastComparison : null;
  const count = (value: number) => value.toLocaleString(i18n.language);

  const form = useForm<CopyValues>({
    t,
    initialValues: {
      safetyBackup: true,
      deleteExtra: false,
      deleteLimitPercent: String(DEFAULT_DELETE_LIMIT_PERCENT),
      confirm: "",
    },
    validate: (values) => {
      const errors = schemaErrors<keyof CopyValues & string>(
        copyFilesRequest,
        { ...values, deleteLimitPercent: Number(values.deleteLimitPercent) },
        { deleteLimitPercent: t("errors.deleteLimitPercent"), confirm: t("errors.confirm") },
      );
      return values.confirm === volumeName ? errors : { ...errors, confirm: t("errors.confirm") };
    },
    onSubmit: async ({ deleteLimitPercent, ...choices }) => {
      const action = await fileSourcesApi.copy(project, service, source.id, {
        ...choices,
        deleteLimitPercent: Number(deleteLimitPercent),
      });
      onStarted(action);
      onClose();
    },
  });

  const { values, errors, pending } = form;

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !pending && onClose()}
      title={t("copy.title")}
      description={
        found === null
          ? t("copy.description")
          : t("copy.found", {
              new: count(found.newFiles),
              changed: count(found.changedFiles),
              size: formatBytes(found.copyBytes),
            })
      }
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={pending}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant={values.deleteExtra ? "danger" : "primary"} pending={pending}>
            {t("copy.confirm")}
          </Button>
        </>
      }
    >
      <fieldset disabled={pending} className="m-0 grid min-w-0 gap-4 border-0 p-0">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <Checkbox
          label={t("copy.safetyBackup")}
          hint={t("copy.safetyBackupHint")}
          checked={values.safetyBackup}
          onChange={(event) => form.set("safetyBackup", event.currentTarget.checked)}
        />
        <Checkbox
          label={t("copy.deleteExtra")}
          hint={
            found === null
              ? t("copy.deleteExtraHint")
              : found.extraFiles === null
                ? t("copy.deleteExtraUnknown")
                : t("copy.deleteExtraFound", { count: found.extraFiles, shown: count(found.extraFiles) })
          }
          disabled={found?.extraFiles === null}
          checked={values.deleteExtra}
          onChange={(event) => form.set("deleteExtra", event.currentTarget.checked)}
        />
        {values.deleteExtra && (
          <Field
            label={t("copy.deleteLimit")}
            hint={t("copy.deleteLimitHint")}
            error={errors.deleteLimitPercent}
            className="pl-6"
          >
            <Input {...form.field("deleteLimitPercent")} mono inputMode="numeric" className="w-24" />
          </Field>
        )}
        <Field
          label={
            <>
              {t("common:confirm.typeToConfirm")} <MonoValue value={volumeName} className="font-medium" />
            </>
          }
          hint={t("common:confirm.typeHint")}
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
