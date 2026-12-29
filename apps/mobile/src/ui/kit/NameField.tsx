import { projectName, resourceName } from "@opsifier/contract";
import { useI18n } from "../../i18n/I18nProvider";
import { TextField } from "./fields";

const RULES = { project: projectName, service: resourceName };

/** The name of a project or a service. The rule it follows turns into the error once it is broken. */
export function NameField({
  of,
  label,
  value,
  onChange,
  autoFocus,
}: {
  of: keyof typeof RULES;
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoFocus?: boolean;
}) {
  const { t } = useI18n();
  const rule = t(`common.nameRule.${of}`);
  const name = value.trim();
  return (
    <TextField
      label={label}
      hint={rule}
      error={name === "" || RULES[of].safeParse(name).success ? null : rule}
      value={value}
      onChangeText={onChange}
      autoFocus={autoFocus}
    />
  );
}
