import {
  defaultLoadCheck,
  MAX_LOAD_COPIES,
  MAX_LOAD_PATHS,
  MAX_LOAD_SECONDS,
  MAX_LOAD_STEPS,
  MAX_LOAD_VISITORS,
  type ServiceLoadChecks,
  type StartLoadCheckRequest,
  startLoadCheckRequest,
} from "@opsifier/contract";
import { useTranslation } from "react-i18next";
import { schemaErrors, useForm } from "../../../../lib/forms";
import { Button, Dialog, Field, FormBanner, Input, Switch, Textarea } from "../../../../ui";
import { linesOf } from "./TestSettings";

interface LoadForm extends Record<string, unknown> {
  paths: string;
  visitors: string;
  seconds: string;
  copies: string;
  stop: boolean;
  uncached: boolean;
  confirm: string;
}

const numberOf = (text: string): number => (text.trim() === "" ? Number.NaN : Number(text));

const requestOf = (form: LoadForm): StartLoadCheckRequest => ({
  paths: linesOf(form.paths),
  visitors: numberOf(form.visitors),
  seconds: numberOf(form.seconds),
  copies: form.copies.split(",").map(numberOf),
  stop: form.stop,
  uncached: form.uncached,
  confirm: form.confirm,
});

function LoadFormFields({
  service,
  state,
  onRun,
  onCancel,
}: {
  service: string;
  state: ServiceLoadChecks;
  onRun: (request: StartLoadCheckRequest) => Promise<void>;
  onCancel: () => void;
}) {
  const { t } = useTranslation(["service-tests", "common"]);
  const form = useForm<LoadForm>({
    t,
    initialValues: {
      paths: state.paths.slice(0, MAX_LOAD_PATHS).join("\n"),
      visitors: String(defaultLoadCheck.visitors),
      seconds: String(defaultLoadCheck.seconds),
      copies: state.fixedPort ? "1" : defaultLoadCheck.copies.join(", "),
      stop: true,
      uncached: false,
      confirm: "",
    },
    validate: (values) => ({
      ...schemaErrors<"paths" | "visitors" | "seconds" | "copies">(startLoadCheckRequest, requestOf(values), {
        paths: t("settings.pathsError", { count: MAX_LOAD_PATHS }),
        visitors: t("load.between", { from: 1, to: MAX_LOAD_VISITORS }),
        seconds: t("load.between", { from: 5, to: MAX_LOAD_SECONDS }),
        copies: t("load.copiesError", { steps: MAX_LOAD_STEPS, to: MAX_LOAD_COPIES }),
      }),
      ...(values.confirm === service ? {} : { confirm: t("load.confirmError", { service }) }),
    }),
    onSubmit: (values) => onRun(requestOf(values)),
  });
  const figure = (name: "visitors" | "seconds") => ({
    ...form.field(name),
    inputMode: "numeric" as const,
    autoComplete: "off",
  });

  return (
    <form onSubmit={form.handleSubmit} noValidate className="grid gap-4">
      {form.banner && <FormBanner>{form.banner}</FormBanner>}
      <Field
        label={t("settings.paths")}
        hint={t("settings.pathsHint", { count: MAX_LOAD_PATHS })}
        error={form.errors.paths}
      >
        <Textarea {...form.field("paths")} mono rows={3} spellCheck={false} autoCapitalize="off" />
      </Field>
      <div className="grid items-start gap-4 sm:grid-cols-2">
        <Field label={t("load.visitors")} hint={t("load.visitorsHint")} error={form.errors.visitors}>
          <Input {...figure("visitors")} />
        </Field>
        <Field label={t("load.seconds")} hint={t("load.secondsHint")} error={form.errors.seconds}>
          <Input {...figure("seconds")} />
        </Field>
      </div>
      <Field
        label={t("load.copies")}
        hint={t(state.fixedPort ? "load.copiesFixed" : "load.copiesHint")}
        error={form.errors.copies}
      >
        <Input {...form.field("copies")} autoComplete="off" disabled={state.fixedPort} />
      </Field>
      <Switch
        label={t("load.stop")}
        hint={t("load.stopHint")}
        checked={form.values.stop}
        onCheckedChange={(checked) => form.set("stop", checked)}
      />
      <Switch
        label={t("load.uncached")}
        hint={t("load.uncachedHint")}
        checked={form.values.uncached}
        onCheckedChange={(checked) => form.set("uncached", checked)}
      />
      <Field
        label={t("load.confirm", { service })}
        hint={t("load.confirmHint", { count: state.copies })}
        error={form.errors.confirm}
      >
        <Input {...form.field("confirm")} mono autoComplete="off" spellCheck={false} autoCapitalize="off" />
      </Field>
      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onCancel}>{t("common:actions.cancel")}</Button>
        <Button type="submit" variant="danger" pending={form.pending}>
          {t("load.start")}
        </Button>
      </div>
    </form>
  );
}

/** What is measured, and the service's name typed: its copies change, and one of them ends. */
export function LoadDialog({
  service,
  state,
  open,
  onOpenChange,
  onRun,
}: {
  service: string;
  state: ServiceLoadChecks;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRun: (request: StartLoadCheckRequest) => Promise<void>;
}) {
  const { t } = useTranslation("service-tests");
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="sm"
      title={t("load.start")}
      description={t("load.about")}
    >
      <LoadFormFields
        service={service}
        state={state}
        onCancel={() => onOpenChange(false)}
        onRun={async (request) => {
          await onRun(request);
          onOpenChange(false);
        }}
      />
    </Dialog>
  );
}
