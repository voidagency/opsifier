import { useTranslation } from "react-i18next";
import { Checkbox, Field, Select, Switch } from "../../ui";
import { EXPIRY_CHOICES, expiresInDays } from "./api";

export interface EphemeralChoice {
  enabled: boolean;
  days: number;
  deleteVolumes: boolean;
}

export const noEphemeral: EphemeralChoice = { enabled: false, days: 7, deleteVolumes: false };

/** What a new project's request carries for this choice. */
export const expiryRequestOf = (choice: EphemeralChoice) =>
  choice.enabled ? { expiresAt: expiresInDays(choice.days), deleteVolumes: choice.deleteVolumes } : undefined;

/** The part of the new project dialog that makes it ephemeral. */
export function EphemeralFields({
  value,
  onChange,
}: {
  value: EphemeralChoice;
  onChange: (value: EphemeralChoice) => void;
}) {
  const { t } = useTranslation("project-expiry");
  return (
    <div className="grid gap-3 border-t pt-4">
      <Switch
        label={t("create.ephemeral")}
        hint={t("create.ephemeralHint")}
        checked={value.enabled}
        onCheckedChange={(enabled) => onChange({ ...value, enabled })}
      />
      {value.enabled && (
        <>
          <Field label={t("create.removeIn")} hint={t("settings.whenHint")}>
            <Select
              value={String(value.days)}
              onValueChange={(days) => onChange({ ...value, days: Number(days) })}
              options={EXPIRY_CHOICES.map((days) => ({
                value: String(days),
                label: t("settings.inDays", { count: days }),
              }))}
            />
          </Field>
          <Checkbox
            label={t("settings.deleteVolumes")}
            hint={t("settings.deleteVolumesHint")}
            checked={value.deleteVolumes}
            onChange={(event) => onChange({ ...value, deleteVolumes: event.currentTarget.checked })}
          />
        </>
      )}
    </div>
  );
}
