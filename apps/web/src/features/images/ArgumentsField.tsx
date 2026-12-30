import { useTranslation } from "react-i18next";
import { Badge, Button, Field, Textarea } from "../../ui";

/** `NAME=value` lines. What is saved shows its names, and its values to whoever asks for them. */
export function ArgumentsField({
  names,
  value,
  onChange,
  onReveal,
  hint,
  error,
}: {
  names: readonly string[];
  /** Undefined while what is saved stays as it is. */
  value: string | undefined;
  onChange: (value: string) => void;
  onReveal: () => Promise<void>;
  hint: string;
  error?: string;
}) {
  const { t } = useTranslation("images");
  if (value === undefined && names.length > 0) {
    return (
      <div className="grid grid-cols-1 gap-1.5">
        <h3 className="text-sm font-medium">{t("form.arguments")}</h3>
        <div className="flex flex-wrap items-center gap-1.5">
          {names.map((name) => (
            <Badge key={name} mono>
              {name}
            </Badge>
          ))}
          <Button size="sm" onClick={onReveal}>
            {t("form.reveal")}
          </Button>
        </div>
        <p className="text-xs text-muted">{hint}</p>
      </div>
    );
  }
  return (
    <Field label={t("form.arguments")} hint={hint} error={error} optional>
      <Textarea
        mono
        rows={3}
        value={value ?? ""}
        onChange={(event) => onChange(event.currentTarget.value)}
        placeholder="APP_ENV=production"
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
      />
    </Field>
  );
}
