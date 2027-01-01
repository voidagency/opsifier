import {
  STUDIO_NODE_VERSIONS,
  type StudioAppDetail,
  type StudioSetup,
  studioSetup,
} from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import type { ChangeEvent } from "react";
import { useTranslation } from "react-i18next";
import { type FieldErrors, useForm } from "../../lib/forms";
import { Button, Dialog, Field, FormBanner, Input, Select, toast } from "../../ui";
import { studioApi, studioAppName, studioKey } from "./api";

/** The names the API gives what a preview runs, which its form goes by. */
type SetupField = `setup.${keyof StudioSetup}`;
export type SetupValues = Record<SetupField, string>;

export const setupValues = (setup: StudioSetup | null): SetupValues => ({
  "setup.directory": setup?.directory ?? "",
  "setup.command": setup?.command ?? "",
  "setup.node": setup?.node ?? "24",
  "setup.port": String(setup?.port ?? 3000),
  "setup.install": setup?.install ?? "",
  "setup.host": setup?.host ?? "",
});

/** The settings the values stand for, or why each field that can't be one of them is refused. */
export function readSetup(
  values: SetupValues,
  t: TFunction,
): { setup: StudioSetup; errors: null } | { setup: null; errors: FieldErrors<SetupField> } {
  const read = studioSetup.safeParse({
    directory: values["setup.directory"].replace(/^\.?\/+|\/+$/g, ""),
    command: values["setup.command"],
    node: values["setup.node"],
    port: Number(values["setup.port"]),
    install: values["setup.install"].trim() === "" ? null : values["setup.install"],
    host: values["setup.host"].trim() === "" ? null : values["setup.host"],
  });
  if (read.success) {
    return { setup: read.data, errors: null };
  }
  const errors: FieldErrors<SetupField> = {};
  for (const issue of read.error.issues) {
    const name = String(issue.path[0]);
    errors[`setup.${name}` as SetupField] ??= t(`studio:setupFields.errors.${name}`);
  }
  return { setup: null, errors };
}

/** What a form of these fields gives them: a part of what `useForm` answers. */
interface SetupForm {
  values: SetupValues;
  errors: FieldErrors<SetupField>;
  set: (name: SetupField, value: string) => void;
}

/** The fields that say what a preview runs, for a form that may have others. */
export function SetupFields({ values, errors, set }: SetupForm) {
  const { t } = useTranslation("studio");
  const text = (name: Exclude<SetupField, "setup.node">) => ({
    name,
    value: values[name],
    onChange: (event: ChangeEvent<HTMLInputElement>) => set(name, event.currentTarget.value),
    autoComplete: "off",
    spellCheck: false,
  });
  return (
    <div className="grid gap-4">
      <Field
        label={t("setupFields.command")}
        hint={t("setupFields.commandHint")}
        error={errors["setup.command"]}
      >
        <Input {...text("setup.command")} mono placeholder="npm run dev" />
      </Field>
      <Field
        label={t("setupFields.directory")}
        hint={t("setupFields.directoryHint")}
        error={errors["setup.directory"]}
        optional
      >
        <Input {...text("setup.directory")} mono placeholder="apps/site" />
      </Field>
      <div className="grid items-start gap-4 sm:grid-cols-2">
        <Field label={t("setupFields.node")} hint={t("setupFields.nodeHint")} error={errors["setup.node"]}>
          <Select
            value={values["setup.node"]}
            onValueChange={(value) => set("setup.node", value)}
            options={STUDIO_NODE_VERSIONS.map((version) => ({ value: version, label: `Node ${version}` }))}
          />
        </Field>
        <Field label={t("setupFields.port")} hint={t("setupFields.portHint")} error={errors["setup.port"]}>
          <Input {...text("setup.port")} mono inputMode="numeric" />
        </Field>
        <Field
          label={t("setupFields.install")}
          hint={t("setupFields.installHint")}
          error={errors["setup.install"]}
          optional
        >
          <Input {...text("setup.install")} mono placeholder="yarn install" />
        </Field>
        <Field
          label={t("setupFields.host")}
          hint={t("setupFields.hostHint")}
          error={errors["setup.host"]}
          optional
        >
          <Input {...text("setup.host")} mono placeholder="www.example.com" />
        </Field>
      </div>
    </div>
  );
}

/** Changes what a project's preview runs: it is deployed again at once, so that it shows whether that works. */
export function SetupDialog({
  app,
  setup,
  onClose,
}: {
  app: StudioAppDetail;
  setup: StudioSetup;
  onClose: () => void;
}) {
  const { t } = useTranslation(["studio", "common"]);
  const queryClient = useQueryClient();
  const form = useForm<SetupValues>({
    t,
    initialValues: setupValues(setup),
    validate: (values) => readSetup(values, t).errors ?? {},
    onSubmit: async (values) => {
      const read = readSetup(values, t);
      if (read.setup === null) {
        return;
      }
      await studioApi.saveSetup(app.project, app.service, { setup: read.setup });
      await queryClient.invalidateQueries({ queryKey: studioKey });
      toast.success(t("setupFields.saved", { name: studioAppName(app) }));
      onClose();
    },
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !form.pending && onClose()}
      title={t("setupFields.title")}
      description={t("setupFields.description")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={form.pending}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t("setupFields.submit")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <SetupFields values={form.values} errors={form.errors} set={form.set} />
      </div>
    </Dialog>
  );
}
