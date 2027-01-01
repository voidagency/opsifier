import {
  defaultSandboxLimits,
  type SandboxModel,
  type SandboxRules,
  sandboxLimits,
} from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useForm } from "../../lib/forms";
import { Button, Dialog, Field, FormBanner, Input, Select, toast } from "../../ui";
import { projectsQuery } from "../projects/api";
import { refreshSandboxes, sandboxesApi } from "./api";

/** Chooses a project that may be copied, or changes what each service of its copies is held to. */
export function ModelDialog({
  model,
  chosen,
  open,
  onOpenChange,
}: {
  /** The one whose limits change. Null to choose another project. */
  model: SandboxModel | null;
  /** Those that may be copied already. */
  chosen: readonly string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation(["sandboxes", "common"]);
  const queryClient = useQueryClient();
  const { data } = useQuery({ ...projectsQuery, enabled: open && model === null });
  const projects = (data?.projects ?? [])
    .filter(({ name, sandboxOf }) => sandboxOf === undefined && !chosen.includes(name))
    .map(({ name }) => name)
    .sort();
  const { memoryMb, cpus } = model ?? defaultSandboxLimits;
  const initialValues = { project: model?.project ?? "", memoryMb: String(memoryMb), cpus: String(cpus) };
  const form = useForm({
    t,
    initialValues,
    validate: (values) => {
      const { shape } = sandboxLimits;
      return {
        ...(values.project === "" ? { project: t("models.pick") } : {}),
        ...(shape.memoryMb.safeParse(Number(values.memoryMb)).success
          ? {}
          : { memoryMb: t("errors.memory") }),
        ...(shape.cpus.safeParse(Number(values.cpus)).success ? {} : { cpus: t("errors.cpus") }),
      };
    },
    onSubmit: async (values) => {
      await sandboxesApi.choose(values.project, {
        memoryMb: Number(values.memoryMb),
        cpus: Number(values.cpus),
      });
      await refreshSandboxes(queryClient);
      onOpenChange(false);
      toast.success(t(model === null ? "models.added" : "models.changed", { project: values.project }));
    },
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: each opening starts from what is set now
  useEffect(() => {
    if (open) {
      form.reset(initialValues);
    }
  }, [open, model]);

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="sm"
      title={model === null ? t("models.add") : t("models.edit", { project: model.project })}
      description={model === null ? t("models.addHint") : undefined}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t(model === null ? "models.submit" : "models.save")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        {model === null && (
          <Field label={t("models.project")} error={form.errors.project} hint={t("models.projectHint")}>
            <Select
              value={form.values.project}
              onValueChange={(project) => form.set("project", project)}
              placeholder={t("models.pick")}
              options={projects.map((name) => ({ value: name, label: name }))}
            />
          </Field>
        )}
        <div className="grid items-start gap-4 sm:grid-cols-2">
          <Field label={t("models.memory")} error={form.errors.memoryMb} hint={t("models.memoryHint")}>
            <Input {...form.field("memoryMb")} inputMode="numeric" />
          </Field>
          <Field label={t("models.cpus")} error={form.errors.cpus} hint={t("models.cpusHint")}>
            <Input {...form.field("cpus")} inputMode="decimal" />
          </Field>
        </div>
        <p className="text-xs text-muted">{t("models.limitsHint")}</p>
      </div>
    </Dialog>
  );
}

/** Has a sandbox made by hand, as a program would with its key. */
export function MakeDialog({
  models,
  rules,
  open,
  onOpenChange,
}: {
  /** The projects that can be copied now. */
  models: readonly string[];
  rules: SandboxRules;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation(["sandboxes", "common"]);
  const queryClient = useQueryClient();
  const initialValues = { model: models[0] ?? "", hours: String(rules.defaultHours) };
  const form = useForm({
    t,
    initialValues,
    validate: ({ hours }) => {
      const asked = Number(hours);
      return Number.isInteger(asked) && asked >= 1 && asked <= rules.maxHours
        ? {}
        : { hours: t("errors.whole", { max: rules.maxHours }) };
    },
    onSubmit: async ({ model, hours }) => {
      const { project } = await sandboxesApi.make({ model, hours: Number(hours) });
      await refreshSandboxes(queryClient);
      onOpenChange(false);
      toast.success(t("make.started", { project }));
    },
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: each opening starts from what is set now
  useEffect(() => {
    if (open) {
      form.reset(initialValues);
    }
  }, [open]);

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="sm"
      title={t("make.title")}
      description={t("make.description")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t("make.submit")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <Field label={t("list.model")} hint={t("make.modelHint")}>
          <Select
            value={form.values.model}
            onValueChange={(model) => form.set("model", model)}
            options={models.map((name) => ({ value: name, label: name }))}
          />
        </Field>
        <Field
          label={t("make.hours")}
          error={form.errors.hours}
          hint={t("panel.maxHoursHint", { max: rules.maxHours })}
        >
          <Input {...form.field("hours")} inputMode="numeric" className="max-w-24" />
        </Field>
      </div>
    </Dialog>
  );
}
